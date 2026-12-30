package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"image"
	"image/jpeg"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
)

const (
	videoChunkSize  = 14000
	maxBufferedAmt  = 2 * 1024 * 1024 // 2 MB buffer for smooth 60 FPS gigabit LAN streaming
	maxStderrBytes  = 8 * 1024        // 8 KB cap for ffmpeg stderr
	maxH264AccBytes = 4 * 1024 * 1024 // 4 MB cap for Annex-B parser accumulator
)

type cappedBuffer struct {
	mu  sync.Mutex
	max int
	buf bytes.Buffer
}

func (cb *cappedBuffer) Write(p []byte) (int, error) {
	cb.mu.Lock()
	defer cb.mu.Unlock()
	if cb.max > 0 {
		rem := cb.max - cb.buf.Len()
		if rem > 0 {
			if len(p) > rem {
				_, _ = cb.buf.Write(p[:rem])
			} else {
				_, _ = cb.buf.Write(p)
			}
		}
	}
	return len(p), nil
}

func (cb *cappedBuffer) String() string {
	cb.mu.Lock()
	defer cb.mu.Unlock()
	return cb.buf.String()
}

type VideoStreamer struct {
	lifecycleMu  sync.Mutex
	mu           sync.Mutex
	cfg          VideoConfig
	cancel       context.CancelFunc
	doneCh       chan struct{}
	videoTrack   *webrtc.TrackLocalStaticSample
	av1Track     *webrtc.TrackLocalStaticSample
	videoDC      *webrtc.DataChannel
	sendCtrlJSON func(v interface{})
	frameID      atomic.Uint32
}

func NewVideoStreamer(track, av1Track *webrtc.TrackLocalStaticSample, sendCtrl func(v interface{})) *VideoStreamer {
	return &VideoStreamer{
		cfg:          DefaultVideoConfig(),
		videoTrack:   track,
		av1Track:     av1Track,
		sendCtrlJSON: sendCtrl,
	}
}

func (vs *VideoStreamer) SetDataChannel(dc *webrtc.DataChannel) {
	vs.mu.Lock()
	vs.videoDC = dc
	vs.mu.Unlock()
}

func (vs *VideoStreamer) GetConfig() VideoConfig {
	vs.mu.Lock()
	defer vs.mu.Unlock()
	return vs.cfg
}

func (vs *VideoStreamer) SetInitialPaused(paused bool) {
	vs.mu.Lock()
	vs.cfg.Paused = paused
	vs.mu.Unlock()
}

func (vs *VideoStreamer) ApplyConfig(cfg VideoConfig) {
	if cfg.FPS < 1 {
		cfg.FPS = 1
	}
	if cfg.FPS > 120 {
		cfg.FPS = 120
	}
	if cfg.Quality < 20 {
		cfg.Quality = 20
	}
	if cfg.Quality > 100 {
		cfg.Quality = 100
	}
	if cfg.Scale <= 0.1 || cfg.Scale > 1.0 {
		cfg.Scale = 0.75
	}
	if cfg.Mode == "" {
		cfg.Mode = "auto"
	}
	cfg.Codec = strings.ToLower(strings.TrimSpace(cfg.Codec))
	if cfg.Codec != "av1" && cfg.Codec != "h264" {
		cfg.Codec = "auto"
	}

	vs.mu.Lock()
	vs.cfg = cfg
	vs.mu.Unlock()
	vs.Restart()
}

func (vs *VideoStreamer) UpdateConfig(cfg VideoConfig) {
	vs.ApplyConfig(cfg)
}

func (vs *VideoStreamer) Start() {
	vs.Restart()
}

func (vs *VideoStreamer) Stop() {
	vs.lifecycleMu.Lock()
	defer vs.lifecycleMu.Unlock()

	vs.mu.Lock()
	cancel := vs.cancel
	done := vs.doneCh
	vs.cancel = nil
	vs.doneCh = nil
	vs.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	if done != nil {
		<-done
	}
}

func (vs *VideoStreamer) Restart() {
	vs.lifecycleMu.Lock()
	defer vs.lifecycleMu.Unlock()

	vs.mu.Lock()
	prevCancel := vs.cancel
	prevDone := vs.doneCh
	vs.cancel = nil
	vs.doneCh = nil
	vs.mu.Unlock()

	if prevCancel != nil {
		prevCancel()
	}
	if prevDone != nil {
		<-prevDone
	}

	vs.mu.Lock()
	cfg := vs.cfg
	if !cfg.Enabled || cfg.Paused {
		vs.mu.Unlock()
		if cfg.Paused {
			log.Printf("[Video] Video capture paused (Input-Only KVM mode)")
			vs.notifyInfo("paused", 0, 0, 0)
		}
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	vs.cancel = cancel
	vs.doneCh = done
	vs.mu.Unlock()

	go func() {
		defer close(done)
		vs.run(ctx, cfg)
	}()
}

func (vs *VideoStreamer) run(ctx context.Context, cfg VideoConfig) {
	screens := ListDisplays()
	if len(screens) == 0 {
		vs.notifyInfo("none", 0, 0, 0)
		return
	}
	if cfg.Display < 0 || cfg.Display >= len(screens) {
		cfg.Display = 0
	}
	sc := screens[cfg.Display]

	// Hardware AV1 path when explicitly requested (codec == "av1") and AV1 track + HW encoder are available.
	// Falls back cleanly to H.264 if hardware AV1 is unavailable or errors out.
	if cfg.Codec == "av1" && (cfg.Mode == "h264" || cfg.Mode == "auto") && HasFFmpeg() && vs.av1Track != nil {
		ffmpegBin := ResolveFFmpegPath()
		av1Enc, vaapiDev := detectHWAV1Encoder(ffmpegBin)
		if av1Enc != "" {
			log.Printf("[Video] Starting AV1 (%s) stream display=%d (%dx%d) fps=%d scale=%.2f idle_save=%v text_sharp=%v",
				av1Enc, cfg.Display, sc.Width, sc.Height, cfg.FPS, cfg.Scale, cfg.IdleSave, cfg.TextSharp)
			if err := vs.runFFmpegAV1(ctx, sc, cfg, av1Enc, vaapiDev); err != nil && ctx.Err() == nil && !errors.Is(err, context.Canceled) {
				log.Printf("[Video] AV1 (%s) stream exited (%v), falling back to H.264", av1Enc, err)
			} else {
				return
			}
		} else {
			log.Printf("[Video] Hardware AV1 unavailable on %s, falling back to H.264", runtime.GOOS)
		}
	}

	// Use bundled/system ffmpeg H.264 on ALL desktop platforms:
	// - Windows: DXGI ddagrab + NVENC/AMF/QSV/libx264
	// - macOS:   ScreenCaptureKit (cf-mac-capture) or screencapture pipe + Apple VideoToolbox HW H.264 (zero Microphone/Camera popups!)
	// - Linux:   x11grab + libx264
	useH264 := (cfg.Mode == "h264" || cfg.Mode == "auto") && (HasFFmpeg() || (runtime.GOOS == "darwin" && resolveMacCaptureHelper() != "")) && vs.videoTrack != nil
	if useH264 {
		log.Printf("[Video] Starting H.264 stream display=%d (%dx%d) fps=%d scale=%.2f idle_save=%v text_sharp=%v",
			cfg.Display, sc.Width, sc.Height, cfg.FPS, cfg.Scale, cfg.IdleSave, cfg.TextSharp)
		if err := vs.runFFmpegH264(ctx, sc, cfg, false); err != nil && ctx.Err() == nil && !errors.Is(err, context.Canceled) {
			if runtime.GOOS == "linux" {
				log.Printf("[Video] Linux H.264 HW attempt exited (%v), retrying with libx264 software encoder", err)
				if swErr := vs.runFFmpegH264(ctx, sc, cfg, true); swErr == nil || ctx.Err() != nil || errors.Is(swErr, context.Canceled) {
					return
				} else {
					err = swErr
				}
			}
			log.Printf("[Video] H.264 stream exited (%v), falling back to native JPEG frames", err)
		} else {
			return
		}
	}

	log.Printf("[Video] Starting native JPEG frame stream display=%d (%dx%d) fps=%d quality=%d scale=%.2f",
		cfg.Display, sc.Width, sc.Height, cfg.FPS, cfg.Quality, cfg.Scale)
	vs.runNativeJPEG(ctx, sc, cfg)
}

func (vs *VideoStreamer) notifyInfo(engine string, w, h, fps int) {
	if vs.sendCtrlJSON != nil {
		vs.sendCtrlJSON(map[string]interface{}{
			"t":      "video_info",
			"engine": engine,
			"width":  w,
			"height": h,
			"fps":    fps,
		})
	}
}

func (vs *VideoStreamer) runNativeJPEG(ctx context.Context, sc ScreenDesc, cfg VideoConfig) {
	outW := int(float64(sc.Width) * cfg.Scale)
	outH := int(float64(sc.Height) * cfg.Scale)
	maxW := 1600
	if cfg.Scale >= 0.99 {
		maxW = 3840
	} else if cfg.Scale >= 0.8 {
		maxW = 2560
	}
	if outW > maxW && sc.Width > 0 {
		outH = sc.Height * maxW / sc.Width
		outW = maxW
	}
	if outW < 320 {
		outW = sc.Width
		outH = sc.Height
	}
	vs.notifyInfo("jpeg", outW, outH, cfg.FPS)

	interval := time.Second / time.Duration(cfg.FPS)
	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	var lastHash uint64
	var lastSent time.Time
	var buf bytes.Buffer
	var reusableDst *image.RGBA

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			vs.mu.Lock()
			dc := vs.videoDC
			vs.mu.Unlock()
			if dc == nil || dc.ReadyState() != webrtc.DataChannelStateOpen {
				continue
			}
			// Keep SCTP queue light so high-priority control channel (mouse/key) never stalls behind JPEG bursts
			if dc.BufferedAmount() > 512*1024 {
				continue
			}

			img, err := CaptureDisplay(cfg.Display)
			if err != nil {
				continue
			}

			var target image.Image = img
			if cfg.Scale < 0.99 {
				reusableDst = downscaleRGBAInto(img, outW, outH, reusableDst)
				target = reusableDst
			}

			h := sampleImageHash(target)
			if h == lastHash && time.Since(lastSent) < 3*time.Second {
				continue // static screen -> save bandwidth
			}
			lastHash = h
			lastSent = time.Now()

			buf.Reset()
			q := cfg.Quality
			if q > 95 {
				q = 95
			}
			if err := jpeg.Encode(&buf, target, &jpeg.Options{Quality: q}); err != nil {
				continue
			}

			data := buf.Bytes()
			b := target.Bounds()
			fid := vs.frameID.Add(1)
			sendFragmentedFrame(dc, fid, uint16(b.Dx()), uint16(b.Dy()), 1, data)
		}
	}
}

func sendFragmentedFrame(dc *webrtc.DataChannel, frameID uint32, w, h uint16, codec byte, payload []byte) {
	total := (len(payload) + videoChunkSize - 1) / videoChunkSize
	if total == 0 {
		total = 1
	}
	if total > 65535 {
		return
	}
	for i := 0; i < total; i++ {
		start := i * videoChunkSize
		end := start + videoChunkSize
		if end > len(payload) {
			end = len(payload)
		}
		chunk := payload[start:end]
		pkt := make([]byte, 17+len(chunk))
		copy(pkt[0:4], "RF01")
		binary.BigEndian.PutUint32(pkt[4:8], frameID)
		binary.BigEndian.PutUint16(pkt[8:10], w)
		binary.BigEndian.PutUint16(pkt[10:12], h)
		binary.BigEndian.PutUint16(pkt[12:14], uint16(i))
		binary.BigEndian.PutUint16(pkt[14:16], uint16(total))
		pkt[16] = codec
		copy(pkt[17:], chunk)
		if err := dc.Send(pkt); err != nil {
			return
		}
	}
}

func downscaleRGBAInto(src *image.RGBA, dstW, dstH int, dst *image.RGBA) *image.RGBA {
	sb := src.Bounds()
	sw, sh := sb.Dx(), sb.Dy()
	if sw <= 0 || sh <= 0 || (sw == dstW && sh == dstH) {
		return src
	}
	if dst == nil || dst.Bounds().Dx() != dstW || dst.Bounds().Dy() != dstH {
		dst = image.NewRGBA(image.Rect(0, 0, dstW, dstH))
	}
	for y := 0; y < dstH; y++ {
		sy := y * sh / dstH
		sRow := sy * src.Stride
		dRow := y * dst.Stride
		for x := 0; x < dstW; x++ {
			sx := x * sw / dstW
			si := sRow + sx*4
			di := dRow + x*4
			dst.Pix[di] = src.Pix[si]
			dst.Pix[di+1] = src.Pix[si+1]
			dst.Pix[di+2] = src.Pix[si+2]
			dst.Pix[di+3] = 255
		}
	}
	return dst
}

func sampleImageHash(img image.Image) uint64 {
	rgba, ok := img.(*image.RGBA)
	if !ok {
		return uint64(time.Now().UnixNano())
	}
	h := fnv.New64a()
	pix := rgba.Pix
	step := len(pix) / 1024
	if step < 4 {
		step = 4
	}
	var sample [4]byte
	for i := 0; i+3 < len(pix); i += step {
		sample[0] = pix[i] & 0xF0
		sample[1] = pix[i+1] & 0xF0
		sample[2] = pix[i+2] & 0xF0
		sample[3] = 0
		_, _ = h.Write(sample[:])
	}
	return h.Sum64()
}

type winFFmpegCaps struct {
	once    sync.Once
	ddagrab bool
	encoder string // "h264_nvenc", "h264_amf", "h264_qsv", or "libx264"
}

var winCaps winFFmpegCaps

func detectWindowsFFmpegCaps(ffmpegBin string) (bool, string) {
	winCaps.once.Do(func() {
		winCaps.encoder = "libx264"
		if runtime.GOOS != "windows" {
			return
		}
		// 1. Probe DXGI Desktop Duplication (ddagrab): 5x faster than GDI BitBlt on 4K displays
		ddaCtx, ddaCancel := context.WithTimeout(context.Background(), 5*time.Second)
		fCmd := exec.CommandContext(ddaCtx, ffmpegBin, "-hide_banner", "-loglevel", "error", "-init_hw_device", "d3d11va",
			"-filter_complex", "ddagrab=output_idx=0:framerate=30:draw_mouse=0,hwdownload,format=bgra",
			"-frames:v", "1", "-f", "null", "-")
		setHiddenProcAttr(fCmd)
		if fCmd.Run() == nil {
			winCaps.ddagrab = true
		}
		ddaCancel()

		// 2. Probe GPU hardware H.264 encoders (NVENC -> AMD AMF -> Intel QSV -> CPU libx264)
		for _, enc := range []struct {
			name string
			args []string
		}{
			{"h264_nvenc", []string{"-preset", "p1", "-tune", "ull", "-rc", "cbr"}},
			{"h264_amf", []string{"-usage", "ultralowlatency", "-quality", "speed", "-rc", "cbr"}},
			{"h264_qsv", []string{"-preset", "veryfast"}},
		} {
			probeArgs := append([]string{
				"-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=black:s=320x180:r=30",
				"-frames:v", "1", "-pix_fmt", "yuv420p", "-c:v", enc.name,
			}, enc.args...)
			probeArgs = append(probeArgs, "-f", "h264", "-")
			pCtx, pCancel := context.WithTimeout(context.Background(), 5*time.Second)
			pCmd := exec.CommandContext(pCtx, ffmpegBin, probeArgs...)
			setHiddenProcAttr(pCmd)
			out, err := pCmd.Output()
			pCancel()
			if err == nil && len(out) > 32 {
				winCaps.encoder = enc.name
				break
			}
		}
		log.Printf("[Video] Windows GPU probe: ddagrab=%v encoder=%s", winCaps.ddagrab, winCaps.encoder)
	})
	return winCaps.ddagrab, winCaps.encoder
}

var (
	darwinEncOnce sync.Once
	darwinEncName = "libx264"
)

func detectDarwinFFmpegEncoder(ffmpegBin string) string {
	darwinEncOnce.Do(func() {
		if runtime.GOOS != "darwin" {
			return
		}
		pCtx, pCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer pCancel()
		pCmd := exec.CommandContext(pCtx, ffmpegBin,
			"-hide_banner", "-loglevel", "error",
			"-f", "lavfi", "-i", "color=c=black:s=320x180:r=30",
			"-frames:v", "1", "-pix_fmt", "yuv420p",
			"-c:v", "h264_videotoolbox", "-realtime", "1",
			"-f", "h264", "-",
		)
		if out, err := pCmd.Output(); err == nil && len(out) > 32 {
			darwinEncName = "h264_videotoolbox"
		}
		log.Printf("[Video] macOS HW encoder probe: encoder=%s", darwinEncName)
	})
	return darwinEncName
}

func resolveMacCaptureHelper() string {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return ""
	}
	p := filepath.Join(home, ".remote-agent", "bin", "cf-mac-capture")
	if info, err := os.Stat(p); err == nil && !info.IsDir() {
		return p
	}
	return ""
}

type linuxFFmpegCaps struct {
	once        sync.Once
	encoder     string // "h264_nvenc", "h264_vaapi", or "libx264"
	vaapiDevice string
}

var linuxCaps linuxFFmpegCaps

func detectLinuxFFmpegEncoder(ffmpegBin string) (string, string) {
	linuxCaps.once.Do(func() {
		linuxCaps.encoder = "libx264"
		if runtime.GOOS != "linux" {
			return
		}
		// 1. Probe NVIDIA NVENC hardware H.264
		nvCtx, nvCancel := context.WithTimeout(context.Background(), 5*time.Second)
		nvCmd := exec.CommandContext(nvCtx, ffmpegBin,
			"-hide_banner", "-loglevel", "error",
			"-f", "lavfi", "-i", "color=c=black:s=320x180:r=30",
			"-frames:v", "1", "-pix_fmt", "yuv420p",
			"-c:v", "h264_nvenc", "-preset", "p1", "-tune", "ull", "-rc", "cbr",
			"-f", "h264", "-",
		)
		out, err := nvCmd.Output()
		nvCancel()
		if err == nil && len(out) > 32 {
			linuxCaps.encoder = "h264_nvenc"
			log.Printf("[Video] Linux GPU probe: encoder=h264_nvenc")
			return
		}

		// 2. Probe Intel / AMD VA-API hardware H.264 (/dev/dri/renderD128, renderD129)
		for _, dev := range []string{"/dev/dri/renderD128", "/dev/dri/renderD129"} {
			if _, statErr := os.Stat(dev); statErr != nil {
				continue
			}
			vCtx, vCancel := context.WithTimeout(context.Background(), 5*time.Second)
			vCmd := exec.CommandContext(vCtx, ffmpegBin,
				"-hide_banner", "-loglevel", "error",
				"-vaapi_device", dev,
				"-f", "lavfi", "-i", "color=c=black:s=320x180:r=30",
				"-frames:v", "1",
				"-vf", "format=nv12,hwupload",
				"-c:v", "h264_vaapi", "-bf", "0", "-g", "30", "-b:v", "2000k",
				"-f", "h264", "-",
			)
			vOut, vErr := vCmd.Output()
			vCancel()
			if vErr == nil && len(vOut) > 32 {
				linuxCaps.encoder = "h264_vaapi"
				linuxCaps.vaapiDevice = dev
				log.Printf("[Video] Linux GPU probe: encoder=h264_vaapi device=%s", dev)
				return
			}
		}
		log.Printf("[Video] Linux GPU probe: encoder=libx264 (CPU software fallback)")
	})
	return linuxCaps.encoder, linuxCaps.vaapiDevice
}

func computeH264BitrateKbps(quality, fps, outW, outH int) int {
	kbps := 3000
	switch {
	case quality < 45:
		kbps = 1000
	case quality < 65:
		kbps = 2600
	case quality < 80:
		kbps = 5500
	case quality < 90:
		kbps = 11000
	default:
		kbps = 16000
	}
	if fps >= 90 {
		kbps = kbps * 15 / 10
	} else if fps >= 60 {
		kbps = kbps * 13 / 10
	} else if fps <= 18 {
		kbps = kbps * 65 / 100
	}
	// Scale bitrate smoothly with output pixel area relative to 1080p (1920x1080 = 2.07M px)
	// so downscaling a 4K display to 720p/540p genuinely slashes WAN bandwidth by 60-85%.
	if outW > 0 && outH > 0 {
		pixels := float64(outW * outH)
		ratio := pixels / (1920.0 * 1080.0)
		// Sub-linear scaling (approx ratio^0.65) keeps 720p crisp while slashing unnecessary bitrate
		var factor float64
		switch {
		case ratio <= 0.30: // <= 540p
			factor = 0.42
		case ratio <= 0.50: // ~720p
			factor = 0.58
		case ratio <= 0.80: // ~900p
			factor = 0.80
		case ratio <= 1.15: // ~1080p
			factor = 1.00
		case ratio <= 2.00: // ~1440p
			factor = 1.35
		default: // 4K
			factor = 1.65
		}
		kbps = int(float64(kbps) * factor)
	}
	if kbps < 450 {
		kbps = 450
	}
	if kbps > 25000 {
		kbps = 25000
	}
	return kbps
}

type hwAV1Caps struct {
	once        sync.Once
	encoder     string // Windows: "av1_amf", "av1_nvenc", "av1_qsv"; Linux: "av1_nvenc", "av1_vaapi"
	vaapiDevice string
}

var av1Caps hwAV1Caps

func detectHWAV1Encoder(ffmpegBin string) (string, string) {
	av1Caps.once.Do(func() {
		if ffmpegBin == "" {
			return
		}
		switch runtime.GOOS {
		case "windows":
			for _, enc := range []struct {
				name string
				args []string
			}{
				{"av1_amf", []string{"-usage", "lowlatency", "-quality", "speed"}},
				{"av1_nvenc", []string{"-preset", "p1", "-tune", "ull"}},
				{"av1_qsv", []string{"-preset", "veryfast"}},
			} {
				probeArgs := append([]string{
					"-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=black:s=320x180:r=30",
					"-frames:v", "1", "-pix_fmt", "yuv420p", "-c:v", enc.name,
				}, enc.args...)
				probeArgs = append(probeArgs, "-f", "ivf", "-")
				pCtx, pCancel := context.WithTimeout(context.Background(), 5*time.Second)
				pCmd := exec.CommandContext(pCtx, ffmpegBin, probeArgs...)
				setHiddenProcAttr(pCmd)
				out, err := pCmd.Output()
				pCancel()
				if err == nil && len(out) > 32 && string(out[:4]) == "DKIF" {
					av1Caps.encoder = enc.name
					break
				}
			}
			log.Printf("[Video] Windows HW AV1 probe: encoder=%q", av1Caps.encoder)
		case "linux":
			nvCtx, nvCancel := context.WithTimeout(context.Background(), 5*time.Second)
			nvCmd := exec.CommandContext(nvCtx, ffmpegBin,
				"-hide_banner", "-loglevel", "error",
				"-f", "lavfi", "-i", "color=c=black:s=320x180:r=30",
				"-frames:v", "1", "-pix_fmt", "yuv420p",
				"-c:v", "av1_nvenc", "-preset", "p1", "-tune", "ull",
				"-f", "ivf", "-",
			)
			out, err := nvCmd.Output()
			nvCancel()
			if err == nil && len(out) > 32 && string(out[:4]) == "DKIF" {
				av1Caps.encoder = "av1_nvenc"
				log.Printf("[Video] Linux HW AV1 probe: encoder=av1_nvenc")
				return
			}
			for _, dev := range []string{"/dev/dri/renderD128", "/dev/dri/renderD129"} {
				if _, statErr := os.Stat(dev); statErr != nil {
					continue
				}
				vCtx, vCancel := context.WithTimeout(context.Background(), 5*time.Second)
				vCmd := exec.CommandContext(vCtx, ffmpegBin,
					"-hide_banner", "-loglevel", "error",
					"-vaapi_device", dev,
					"-f", "lavfi", "-i", "color=c=black:s=320x180:r=30",
					"-frames:v", "1",
					"-vf", "format=nv12,hwupload",
					"-c:v", "av1_vaapi", "-g", "30", "-b:v", "2000k",
					"-f", "ivf", "-",
				)
				vOut, vErr := vCmd.Output()
				vCancel()
				if vErr == nil && len(vOut) > 32 && string(vOut[:4]) == "DKIF" {
					av1Caps.encoder = "av1_vaapi"
					av1Caps.vaapiDevice = dev
					log.Printf("[Video] Linux HW AV1 probe: encoder=av1_vaapi device=%s", dev)
					return
				}
			}
			log.Printf("[Video] Linux HW AV1 probe: unavailable")
		}
	})
	return av1Caps.encoder, av1Caps.vaapiDevice
}

func computeH264BitrateKbpsForConfig(cfg VideoConfig, outW, outH int) int {
	kbps := computeH264BitrateKbps(cfg.Quality, cfg.FPS, outW, outH)
	if cfg.TextSharp {
		kbps = kbps * 135 / 100
		if kbps > 25000 {
			kbps = 25000
		}
	}
	return kbps
}

func computeH264Bitrate(quality, fps, outW, outH int) string {
	return fmt.Sprintf("%dk", computeH264BitrateKbps(quality, fps, outW, outH))
}

func computeBitrateForConfig(cfg VideoConfig, outW, outH int) string {
	return fmt.Sprintf("%dk", computeH264BitrateKbpsForConfig(cfg, outW, outH))
}

func (vs *VideoStreamer) runFFmpegAV1(ctx context.Context, sc ScreenDesc, cfg VideoConfig, av1Enc, vaapiDev string) error {
	ffmpegBin := ResolveFFmpegPath()
	if ffmpegBin == "" {
		return errors.New("ffmpeg unavailable")
	}

	outW := int(float64(sc.Width)*cfg.Scale) &^ 1
	outH := int(float64(sc.Height)*cfg.Scale) &^ 1
	if outW < 320 {
		outW = sc.Width &^ 1
		outH = sc.Height &^ 1
	}

	scaleFlags := "fast_bilinear"
	if cfg.TextSharp {
		scaleFlags = "lanczos"
	}

	args := []string{"-hide_banner", "-loglevel", "error", "-nostats"}
	fpsStr := strconv.Itoa(cfg.FPS)

	switch runtime.GOOS {
	case "windows":
		useDDA, _ := detectWindowsFFmpegCaps(ffmpegBin)
		if useDDA {
			args = append(args,
				"-init_hw_device", "d3d11va",
				"-filter_complex", fmt.Sprintf(
					"ddagrab=output_idx=%d:framerate=%s:draw_mouse=0,hwdownload,format=bgra,scale=%d:%d:flags=%s,format=yuv420p",
					cfg.Display, fpsStr, outW, outH, scaleFlags,
				),
			)
		} else {
			args = append(args,
				"-f", "gdigrab",
				"-framerate", fpsStr,
				"-draw_mouse", "0",
				"-offset_x", strconv.Itoa(sc.X),
				"-offset_y", strconv.Itoa(sc.Y),
				"-video_size", fmt.Sprintf("%dx%d", sc.Width, sc.Height),
				"-i", "desktop",
				"-vf", fmt.Sprintf("scale=%d:%d:flags=%s,format=yuv420p", outW, outH, scaleFlags),
			)
		}
	case "linux":
		if strings.EqualFold(os.Getenv("XDG_SESSION_TYPE"), "wayland") || os.Getenv("WAYLAND_DISPLAY") != "" {
			return errors.New("x11grab AV1 unavailable under Wayland; falling back to Wayland Mutter pipeline")
		}
		displayEnv := os.Getenv("DISPLAY")
		if displayEnv == "" {
			displayEnv = ":0.0"
		}
		if av1Enc == "av1_vaapi" && vaapiDev != "" {
			args = append(args,
				"-vaapi_device", vaapiDev,
				"-f", "x11grab",
				"-framerate", fpsStr,
				"-video_size", fmt.Sprintf("%dx%d", sc.Width, sc.Height),
				"-i", fmt.Sprintf("%s+%d,%d", displayEnv, sc.X, sc.Y),
				"-vf", fmt.Sprintf("scale=%d:%d:flags=%s,format=nv12,hwupload", outW, outH, scaleFlags),
			)
		} else {
			args = append(args,
				"-f", "x11grab",
				"-framerate", fpsStr,
				"-video_size", fmt.Sprintf("%dx%d", sc.Width, sc.Height),
				"-i", fmt.Sprintf("%s+%d,%d", displayEnv, sc.X, sc.Y),
				"-vf", fmt.Sprintf("scale=%d:%d:flags=%s,format=yuv420p", outW, outH, scaleFlags),
			)
		}
	default:
		return fmt.Errorf("hardware AV1 unsupported on %s", runtime.GOOS)
	}

	bitrate := computeBitrateForConfig(cfg, outW, outH)
	gop := strconv.Itoa(cfg.FPS)
	engineLabel := "av1"

	switch av1Enc {
	case "av1_amf":
		engineLabel = "av1-amf"
		args = append(args,
			"-pix_fmt", "yuv420p",
			"-c:v", "av1_amf",
			"-usage", "lowlatency",
			"-quality", "speed",
		)
		if cfg.IdleSave {
			qv := "24"
			if cfg.TextSharp {
				qv = "18"
			}
			args = append(args, "-rc", "qvbr", "-qvbr_quality_level", qv, "-maxrate", bitrate)
		} else {
			args = append(args, "-rc", "cbr", "-b:v", bitrate, "-maxrate", bitrate)
		}
		args = append(args, "-g", gop, "-header_insertion_mode", "gop", "-f", "ivf", "pipe:1")
	case "av1_nvenc":
		engineLabel = "av1-nvenc"
		args = append(args,
			"-pix_fmt", "yuv420p",
			"-c:v", "av1_nvenc",
			"-preset", "p1",
			"-tune", "ull",
		)
		if cfg.IdleSave {
			cq := "24"
			if cfg.TextSharp {
				cq = "18"
			}
			args = append(args, "-rc", "vbr", "-cq", cq, "-b:v", "0", "-maxrate", bitrate, "-bufsize", bitrate)
		} else {
			args = append(args, "-rc", "cbr", "-b:v", bitrate, "-maxrate", bitrate)
		}
		args = append(args, "-g", gop, "-f", "ivf", "pipe:1")
	case "av1_qsv":
		engineLabel = "av1-qsv"
		args = append(args,
			"-pix_fmt", "yuv420p",
			"-c:v", "av1_qsv",
			"-preset", "veryfast",
		)
		if cfg.IdleSave {
			q := "24"
			if cfg.TextSharp {
				q = "18"
			}
			args = append(args, "-global_quality", q, "-maxrate", bitrate)
		} else {
			args = append(args, "-b:v", bitrate, "-maxrate", bitrate)
		}
		args = append(args, "-g", gop, "-f", "ivf", "pipe:1")
	case "av1_vaapi":
		engineLabel = "av1-vaapi"
		args = append(args, "-c:v", "av1_vaapi")
		if cfg.IdleSave {
			args = append(args, "-rc_mode", "VBR", "-b:v", bitrate, "-maxrate", bitrate)
		} else {
			args = append(args, "-b:v", bitrate, "-maxrate", bitrate)
		}
		args = append(args, "-g", gop, "-f", "ivf", "pipe:1")
	default:
		return fmt.Errorf("unknown AV1 encoder: %s", av1Enc)
	}

	cmd := exec.CommandContext(ctx, ffmpegBin, args...)
	setHiddenProcAttr(cmd)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	stderrBuf := &cappedBuffer{max: maxStderrBytes}
	cmd.Stderr = stderrBuf

	if err := cmd.Start(); err != nil {
		return err
	}
	defer func() {
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
		_ = cmd.Wait()
	}()

	return vs.pumpIVFToWebRTC(ctx, stdout, stderrBuf, engineLabel, outW, outH, cfg.FPS)
}

func (vs *VideoStreamer) pumpIVFToWebRTC(ctx context.Context, stdout io.Reader, stderrBuf *cappedBuffer, engineLabel string, outW, outH, fps int) error {
	var fileHdr [32]byte
	if _, err := io.ReadFull(stdout, fileHdr[:]); err != nil {
		return fmt.Errorf("ivf header read failed (%v): %s", err, stderrBuf.String())
	}
	if string(fileHdr[0:4]) != "DKIF" {
		return fmt.Errorf("invalid ivf magic %q: %s", string(fileHdr[0:4]), stderrBuf.String())
	}
	if string(fileHdr[8:12]) != "AV01" {
		return fmt.Errorf("unexpected ivf fourcc %q (want AV01): %s", string(fileHdr[8:12]), stderrBuf.String())
	}
	hdrLen := int(binary.LittleEndian.Uint16(fileHdr[6:8]))
	if hdrLen < 32 || hdrLen > 1024 {
		return fmt.Errorf("invalid ivf header length %d: %s", hdrLen, stderrBuf.String())
	}
	if hdrLen > 32 {
		skip := make([]byte, hdrLen-32)
		if _, err := io.ReadFull(stdout, skip); err != nil {
			return fmt.Errorf("ivf extended header read failed (%v): %s", err, stderrBuf.String())
		}
	}

	vs.notifyInfo(engineLabel, outW, outH, fps)
	defaultDur := time.Second / time.Duration(fps)
	lastFrameTime := time.Now()

	var frameHdr [12]byte
	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if _, err := io.ReadFull(stdout, frameHdr[:]); err != nil {
			if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
				return fmt.Errorf("ffmpeg ivf eof: %s", stderrBuf.String())
			}
			return err
		}
		frameSize := binary.LittleEndian.Uint32(frameHdr[0:4])
		if frameSize == 0 {
			continue
		}
		if frameSize > 16*1024*1024 {
			return fmt.Errorf("invalid ivf frame size: %d", frameSize)
		}
		obuFrame := make([]byte, frameSize)
		if _, err := io.ReadFull(stdout, obuFrame); err != nil {
			if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
				return fmt.Errorf("ffmpeg ivf body eof: %s", stderrBuf.String())
			}
			return err
		}

		now := time.Now()
		dur := now.Sub(lastFrameTime)
		lastFrameTime = now
		if dur <= 0 || dur > 250*time.Millisecond {
			dur = defaultDur
		}
		if err := vs.av1Track.WriteSample(media.Sample{
			Data:     obuFrame,
			Duration: dur,
		}); err != nil {
			return err
		}
	}
}

// runFFmpegH264 uses native zero-copy VideoToolbox (macOS cf-mac-capture) or bundled/system ffmpeg
// (DXGI ddagrab + GPU HW encoder on Windows, x11grab + NVENC/VAAPI/libx264 on Linux) to stream H.264 Annex-B into WebRTC VideoTrack.
func (vs *VideoStreamer) runFFmpegH264(ctx context.Context, sc ScreenDesc, cfg VideoConfig, forceSW bool) error {
	outW := int(float64(sc.Width)*cfg.Scale) &^ 1
	outH := int(float64(sc.Height)*cfg.Scale) &^ 1
	if outW < 320 {
		outW = sc.Width &^ 1
		outH = sc.Height &^ 1
	}

	// Fast path on macOS: zero-copy ScreenCaptureKit (NV12) -> VideoToolbox H.264 Annex-B directly in cf-mac-capture!
	// Zero BGRA pipe copy, zero CPU swscale, zero ffmpeg process overhead.
	if runtime.GOOS == "darwin" {
		if sckBin := resolveMacCaptureHelper(); sckBin != "" {
			bitrateKbps := computeH264BitrateKbpsForConfig(cfg, outW, outH)
			cmd := exec.CommandContext(ctx, sckBin,
				strconv.Itoa(cfg.Display),
				strconv.Itoa(outW),
				strconv.Itoa(outH),
				strconv.Itoa(cfg.FPS),
				strconv.Itoa(bitrateKbps),
			)
			stdout, err := cmd.StdoutPipe()
			if err == nil {
				stderrBuf := &cappedBuffer{max: maxStderrBytes}
				cmd.Stderr = stderrBuf
				if startErr := cmd.Start(); startErr == nil {
					defer func() {
						if cmd.Process != nil {
							_ = cmd.Process.Kill()
						}
						_ = cmd.Wait()
					}()
					return vs.pumpAnnexBToWebRTC(ctx, stdout, stderrBuf, "h264-vt-zc", outW, outH, cfg.FPS)
				}
			}
		}
	}

	// Fast path on Linux Wayland (GNOME Mutter): PipeWire ScreenCast -> NVENC / VA-API / x264 H.264!
	// Works natively on Ubuntu 24.04/26.04 GNOME Wayland with zero X11, zero sudo, zero black screen.
	if runtime.GOOS == "linux" {
		if handled, err := vs.startLinuxWaylandH264(ctx, sc, cfg, outW, outH, forceSW); handled {
			return err
		}
	}

	ffmpegBin := ResolveFFmpegPath()
	if ffmpegBin == "" {
		return errors.New("ffmpeg unavailable")
	}

	args := []string{"-hide_banner", "-loglevel", "error", "-nostats"}
	fpsStr := strconv.Itoa(cfg.FPS)
	scaleFlags := "fast_bilinear"
	if cfg.TextSharp {
		scaleFlags = "lanczos"
	}
	encoderName := "libx264"
	engineLabel := "h264"

	var darwinCapCmd *exec.Cmd
	var darwinFeedCancel context.CancelFunc
	darwinPipeMode := "" // "sck" or "screencapture"

	switch runtime.GOOS {
	case "windows":
		useDDA, hwEnc := detectWindowsFFmpegCaps(ffmpegBin)
		encoderName = hwEnc
		if useDDA {
			args = append(args,
				"-init_hw_device", "d3d11va",
				"-filter_complex", fmt.Sprintf(
					"ddagrab=output_idx=%d:framerate=%s:draw_mouse=0,hwdownload,format=bgra,scale=%d:%d:flags=%s,format=yuv420p",
					cfg.Display, fpsStr, outW, outH, scaleFlags,
				),
			)
		} else {
			args = append(args,
				"-f", "gdigrab",
				"-framerate", fpsStr,
				"-draw_mouse", "0",
				"-offset_x", strconv.Itoa(sc.X),
				"-offset_y", strconv.Itoa(sc.Y),
				"-video_size", fmt.Sprintf("%dx%d", sc.Width, sc.Height),
				"-i", "desktop",
				"-vf", fmt.Sprintf("scale=%d:%d:flags=%s,format=yuv420p", outW, outH, scaleFlags),
			)
		}
	case "darwin":
		encoderName = detectDarwinFFmpegEncoder(ffmpegBin)
		if sckBin := resolveMacCaptureHelper(); sckBin != "" {
			darwinPipeMode = "sck"
			darwinCapCmd = exec.CommandContext(ctx, sckBin,
				strconv.Itoa(cfg.Display), strconv.Itoa(outW), strconv.Itoa(outH), fpsStr)
			args = append(args,
				"-f", "rawvideo",
				"-pix_fmt", "bgra",
				"-video_size", fmt.Sprintf("%dx%d", outW, outH),
				"-framerate", fpsStr,
				"-i", "pipe:0",
				"-vf", "format=yuv420p",
			)
		} else {
			darwinPipeMode = "screencapture"
			args = append(args,
				"-f", "image2pipe",
				"-vcodec", "mjpeg",
				"-framerate", fpsStr,
				"-i", "pipe:0",
				"-vf", fmt.Sprintf("scale=%d:%d:flags=%s,format=yuv420p", outW, outH, scaleFlags),
			)
		}
	default: // linux
		displayEnv := os.Getenv("DISPLAY")
		if displayEnv == "" {
			displayEnv = ":0.0"
		}
		vaapiDev := ""
		if !forceSW {
			encoderName, vaapiDev = detectLinuxFFmpegEncoder(ffmpegBin)
		}
		if encoderName == "h264_vaapi" && vaapiDev != "" {
			args = append(args,
				"-vaapi_device", vaapiDev,
				"-f", "x11grab",
				"-framerate", fpsStr,
				"-video_size", fmt.Sprintf("%dx%d", sc.Width, sc.Height),
				"-i", fmt.Sprintf("%s+%d,%d", displayEnv, sc.X, sc.Y),
				"-vf", fmt.Sprintf("scale=%d:%d:flags=%s,format=nv12,hwupload", outW, outH, scaleFlags),
			)
		} else {
			args = append(args,
				"-f", "x11grab",
				"-framerate", fpsStr,
				"-video_size", fmt.Sprintf("%dx%d", sc.Width, sc.Height),
				"-i", fmt.Sprintf("%s+%d,%d", displayEnv, sc.X, sc.Y),
				"-vf", fmt.Sprintf("scale=%d:%d:flags=%s,format=yuv420p", outW, outH, scaleFlags),
			)
		}
	}

	bitrate := computeBitrateForConfig(cfg, outW, outH)
	gop := strconv.Itoa(cfg.FPS)

	switch encoderName {
	case "h264_amf":
		engineLabel = "h264-amf"
		args = append(args,
			"-pix_fmt", "yuv420p",
			"-c:v", "h264_amf",
			"-usage", "ultralowlatency",
			"-quality", "speed",
		)
		if cfg.TextSharp {
			args = append(args, "-profile:v", "high")
		}
		if cfg.IdleSave {
			qv := "24"
			if cfg.TextSharp {
				qv = "18"
			}
			args = append(args,
				"-rc", "qvbr",
				"-qvbr_quality_level", qv,
				"-maxrate", bitrate,
			)
		} else {
			args = append(args,
				"-rc", "cbr",
				"-b:v", bitrate,
				"-maxrate", bitrate,
			)
		}
		args = append(args,
			"-g", gop,
			"-bf", "0",
			"-f", "h264",
			"pipe:1",
		)
	case "h264_nvenc":
		engineLabel = "h264-nvenc"
		args = append(args,
			"-pix_fmt", "yuv420p",
			"-c:v", "h264_nvenc",
			"-preset", "p1",
			"-tune", "ull",
		)
		if cfg.TextSharp {
			args = append(args, "-profile:v", "high")
		}
		if cfg.IdleSave {
			cq := "23"
			if cfg.TextSharp {
				cq = "18"
			}
			args = append(args,
				"-rc", "vbr",
				"-cq", cq,
				"-b:v", "0",
				"-maxrate", bitrate,
				"-bufsize", bitrate,
			)
		} else {
			args = append(args,
				"-rc", "cbr",
				"-b:v", bitrate,
				"-maxrate", bitrate,
			)
		}
		args = append(args,
			"-g", gop,
			"-bf", "0",
			"-forced-idr", "1",
			"-f", "h264",
			"pipe:1",
		)
	case "h264_qsv":
		engineLabel = "h264-qsv"
		args = append(args,
			"-pix_fmt", "yuv420p",
			"-c:v", "h264_qsv",
			"-preset", "veryfast",
		)
		if cfg.TextSharp {
			args = append(args, "-profile:v", "high")
		}
		if cfg.IdleSave {
			q := "23"
			if cfg.TextSharp {
				q = "18"
			}
			args = append(args,
				"-global_quality", q,
				"-maxrate", bitrate,
			)
		} else {
			args = append(args,
				"-b:v", bitrate,
				"-maxrate", bitrate,
			)
		}
		args = append(args,
			"-g", gop,
			"-bf", "0",
			"-f", "h264",
			"pipe:1",
		)
	case "h264_vaapi":
		engineLabel = "h264-vaapi"
		args = append(args, "-c:v", "h264_vaapi")
		if cfg.TextSharp {
			args = append(args, "-profile:v", "high")
		}
		if cfg.IdleSave {
			args = append(args,
				"-rc_mode", "VBR",
				"-b:v", bitrate,
				"-maxrate", bitrate,
			)
		} else {
			args = append(args,
				"-b:v", bitrate,
				"-maxrate", bitrate,
			)
		}
		args = append(args,
			"-g", gop,
			"-bf", "0",
			"-f", "h264",
			"pipe:1",
		)
	case "h264_videotoolbox":
		engineLabel = "h264-vt"
		profile := "baseline"
		if cfg.TextSharp {
			profile = "high"
		}
		args = append(args,
			"-pix_fmt", "yuv420p",
			"-c:v", "h264_videotoolbox",
			"-realtime", "1",
			"-allow_sw", "1",
			"-profile:v", profile,
		)
		if cfg.IdleSave {
			qv := "65"
			if cfg.TextSharp {
				qv = "80"
			}
			args = append(args,
				"-q:v", qv,
				"-maxrate", bitrate,
			)
		} else {
			args = append(args,
				"-b:v", bitrate,
				"-maxrate", bitrate,
			)
		}
		args = append(args,
			"-g", gop,
			"-bf", "0",
			"-f", "h264",
			"pipe:1",
		)
	default:
		engineLabel = "h264"
		profile := "baseline"
		if cfg.TextSharp {
			profile = "high"
		}
		args = append(args,
			"-pix_fmt", "yuv420p",
			"-c:v", "libx264",
			"-preset", "ultrafast",
			"-tune", "zerolatency",
			"-profile:v", profile,
			"-level", "5.1",
			"-g", gop,
			"-keyint_min", gop,
			"-sc_threshold", "0",
		)
		if cfg.IdleSave {
			crf := "24"
			if cfg.TextSharp {
				crf = "18"
			}
			args = append(args,
				"-crf", crf,
				"-maxrate", bitrate,
				"-bufsize", bitrate,
			)
		} else {
			args = append(args,
				"-b:v", bitrate,
				"-maxrate", bitrate,
				"-bufsize", bitrate,
			)
		}
		args = append(args,
			"-x264-params", "repeat-headers=1:slices=1:sliced-threads=0:bframes=0:annexb=1",
			"-f", "h264",
			"pipe:1",
		)
	}

	cmd := exec.CommandContext(ctx, ffmpegBin, args...)
	setHiddenProcAttr(cmd)
	var ffmpegStdin io.WriteCloser
	if darwinPipeMode == "sck" && darwinCapCmd != nil {
		capStdout, err := darwinCapCmd.StdoutPipe()
		if err != nil {
			return err
		}
		capErrBuf := &cappedBuffer{max: maxStderrBytes}
		darwinCapCmd.Stderr = capErrBuf
		cmd.Stdin = capStdout
		if err := darwinCapCmd.Start(); err != nil {
			return fmt.Errorf("start cf-mac-capture: %w", err)
		}
		defer func() {
			if darwinCapCmd.Process != nil {
				_ = darwinCapCmd.Process.Kill()
			}
			_ = darwinCapCmd.Wait()
		}()
	} else if darwinPipeMode == "screencapture" {
		sp, err := cmd.StdinPipe()
		if err != nil {
			return err
		}
		ffmpegStdin = sp
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	stderrBuf := &cappedBuffer{max: maxStderrBytes}
	cmd.Stderr = stderrBuf

	if err := cmd.Start(); err != nil {
		return err
	}
	if darwinPipeMode == "screencapture" && ffmpegStdin != nil {
		feedCtx, cancel := context.WithCancel(ctx)
		darwinFeedCancel = cancel
		go func() {
			defer ffmpegStdin.Close()
			tmpJPG := filepath.Join(os.TempDir(), fmt.Sprintf("cf_sc_h264_%d.jpg", os.Getpid()))
			defer os.Remove(tmpJPG)
			dispArg := strconv.Itoa(cfg.Display + 1)
			iv := time.Second / time.Duration(cfg.FPS)
			if iv < 16*time.Millisecond {
				iv = 16 * time.Millisecond
			}
			tk := time.NewTicker(iv)
			defer tk.Stop()
			for {
				select {
				case <-feedCtx.Done():
					return
				case <-tk.C:
					scCmd := exec.CommandContext(feedCtx, "/usr/sbin/screencapture", "-x", "-t", "jpg", "-D", dispArg, tmpJPG)
					if scCmd.Run() == nil {
						if data, err := os.ReadFile(tmpJPG); err == nil && len(data) > 512 {
							if _, wErr := ffmpegStdin.Write(data); wErr != nil {
								return
							}
						}
					}
				}
			}
		}()
	}
	defer func() {
		if darwinFeedCancel != nil {
			darwinFeedCancel()
		}
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
		_ = cmd.Wait()
	}()

	return vs.pumpAnnexBToWebRTC(ctx, stdout, stderrBuf, engineLabel, outW, outH, cfg.FPS)
}

func (vs *VideoStreamer) pumpAnnexBToWebRTC(ctx context.Context, stdout io.Reader, stderrBuf *cappedBuffer, engineLabel string, outW, outH, fps int) error {
	vs.notifyInfo(engineLabel, outW, outH, fps)
	defaultDur := time.Second / time.Duration(fps)
	lastFrameTime := time.Now()

	// Parse H.264 Annex-B NALUs (single slice per frame) and emit clean SPS+PPS+IDR / P-frame samples.
	// Cache SPS (7) & PPS (8) so hardware encoders that omit repeating them on subsequent IDRs (e.g. vah264lpenc without h264parse) still decode cleanly.
	buf := make([]byte, 128*1024)
	acc := make([]byte, 0, 512*1024)
	var frameBuf bytes.Buffer
	var cachedSPS, cachedPPS []byte
	hasInlineSPS, hasInlinePPS := false, false
	gotIDR := false

	flushFrame := func() error {
		if frameBuf.Len() == 0 {
			return nil
		}
		data := append([]byte(nil), frameBuf.Bytes()...)
		frameBuf.Reset()
		hasInlineSPS, hasInlinePPS = false, false
		now := time.Now()
		dur := now.Sub(lastFrameTime)
		lastFrameTime = now
		if dur <= 0 || dur > 250*time.Millisecond {
			dur = defaultDur
		}
		return vs.videoTrack.WriteSample(media.Sample{
			Data:     data,
			Duration: dur,
		})
	}

	for {
		n, readErr := stdout.Read(buf)
		if n > 0 {
			acc = append(acc, buf[:n]...)
			if len(acc) > maxH264AccBytes {
				// Prevent unbounded memory growth if no valid start code arrives
				acc = acc[:0]
				frameBuf.Reset()
				hasInlineSPS, hasInlinePPS = false, false
				gotIDR = false
				continue
			}
			consumed := 0
			for {
				start := findStartCode(acc, consumed)
				if start < 0 {
					break
				}
				next := findStartCode(acc, start+3)
				if next < 0 {
					break
				}
				nalu := acc[start:next]
				consumed = next
				nalType := naluType(nalu)
				if nalType == 6 || nalType == 9 {
					continue // skip SEI / AUD
				}
				if nalType == 7 {
					cachedSPS = append(cachedSPS[:0], nalu...)
					hasInlineSPS = true
					frameBuf.Write(nalu)
					continue
				}
				if nalType == 8 {
					cachedPPS = append(cachedPPS[:0], nalu...)
					hasInlinePPS = true
					frameBuf.Write(nalu)
					continue
				}
				if nalType == 5 {
					if !hasInlineSPS && len(cachedSPS) > 0 {
						frameBuf.Write(cachedSPS)
					}
					if !hasInlinePPS && len(cachedPPS) > 0 {
						frameBuf.Write(cachedPPS)
					}
					gotIDR = true
					frameBuf.Write(nalu)
					if err := flushFrame(); err != nil {
						return err
					}
					continue
				}
				if nalType == 1 {
					if !gotIDR {
						frameBuf.Reset()
						hasInlineSPS, hasInlinePPS = false, false
						continue
					}
					frameBuf.Write(nalu)
					if err := flushFrame(); err != nil {
						return err
					}
				}
			}
			if consumed > 0 {
				rem := len(acc) - consumed
				copy(acc, acc[consumed:])
				acc = acc[:rem]
			}
		}
		if readErr != nil {
			if readErr == io.EOF {
				return fmt.Errorf("ffmpeg eof: %s", stderrBuf.String())
			}
			return readErr
		}
	}
}

func findStartCode(b []byte, from int) int {
	for i := from; i+3 < len(b); i++ {
		if b[i] == 0 && b[i+1] == 0 {
			if b[i+2] == 1 {
				return i
			}
			if b[i+2] == 0 && i+3 < len(b) && b[i+3] == 1 {
				return i
			}
		}
	}
	return -1
}

func naluType(nalu []byte) byte {
	if len(nalu) >= 4 && nalu[2] == 1 {
		return nalu[3] & 0x1F
	}
	if len(nalu) >= 5 && nalu[3] == 1 {
		return nalu[4] & 0x1F
	}
	return 0
}

func mustJSON(v interface{}) json.RawMessage {
	b, _ := json.Marshal(v)
	return b
}
