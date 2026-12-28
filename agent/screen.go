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
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
)

const (
	videoChunkSize = 14000
	maxBufferedAmt = 2 * 1024 * 1024 // 2 MB buffer for smooth 60 FPS gigabit LAN streaming
)

type VideoStreamer struct {
	mu           sync.Mutex
	cfg          VideoConfig
	cancel       context.CancelFunc
	videoTrack   *webrtc.TrackLocalStaticSample
	videoDC      *webrtc.DataChannel
	sendCtrlJSON func(v interface{})
	frameID      uint32
}

func NewVideoStreamer(track *webrtc.TrackLocalStaticSample, sendCtrl func(v interface{})) *VideoStreamer {
	return &VideoStreamer{
		cfg:          DefaultVideoConfig(),
		videoTrack:   track,
		sendCtrlJSON: sendCtrl,
	}
}

func (vs *VideoStreamer) SetDataChannel(dc *webrtc.DataChannel) {
	vs.mu.Lock()
	vs.videoDC = dc
	vs.mu.Unlock()
}

func (vs *VideoStreamer) UpdateConfig(cfg VideoConfig) {
	if cfg.FPS < 1 {
		cfg.FPS = 1
	}
	if cfg.FPS > 120 {
		cfg.FPS = 120
	}
	if cfg.Quality < 20 {
		cfg.Quality = 20
	}
	if cfg.Quality > 95 {
		cfg.Quality = 95
	}
	if cfg.Scale <= 0.1 || cfg.Scale > 1.0 {
		cfg.Scale = 0.75
	}
	if cfg.Mode == "" {
		cfg.Mode = "auto"
	}

	vs.mu.Lock()
	vs.cfg = cfg
	vs.mu.Unlock()
	vs.Restart()
}

func (vs *VideoStreamer) Start() {
	vs.Restart()
}

func (vs *VideoStreamer) Stop() {
	vs.mu.Lock()
	if vs.cancel != nil {
		vs.cancel()
		vs.cancel = nil
	}
	vs.mu.Unlock()
}

func (vs *VideoStreamer) Restart() {
	vs.mu.Lock()
	if vs.cancel != nil {
		vs.cancel()
		vs.cancel = nil
	}
	cfg := vs.cfg
	if !cfg.Enabled {
		vs.mu.Unlock()
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	vs.cancel = cancel
	vs.mu.Unlock()

	go vs.run(ctx, cfg)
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

	useH264 := (cfg.Mode == "h264" || cfg.Mode == "auto") && HasFFmpeg() && vs.videoTrack != nil
	if useH264 {
		log.Printf("[Video] Starting H.264 ffmpeg stream display=%d (%dx%d) fps=%d scale=%.2f",
			cfg.Display, sc.Width, sc.Height, cfg.FPS, cfg.Scale)
		if err := vs.runFFmpegH264(ctx, sc, cfg); err != nil && !errors.Is(err, context.Canceled) {
			log.Printf("[Video] H.264 ffmpeg exited (%v), falling back to native JPEG frames", err)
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
			if dc.BufferedAmount() > maxBufferedAmt {
				continue // backpressure: drop frame to keep latency low
			}

			img, err := CaptureDisplay(cfg.Display)
			if err != nil {
				continue
			}

			var target image.Image = img
			if cfg.Scale < 0.99 {
				target = downscaleRGBA(img, outW, outH)
			}

			h := sampleImageHash(target)
			if h == lastHash && time.Since(lastSent) < 3*time.Second {
				continue // static screen -> save bandwidth
			}
			lastHash = h
			lastSent = time.Now()

			buf.Reset()
			if err := jpeg.Encode(&buf, target, &jpeg.Options{Quality: cfg.Quality}); err != nil {
				continue
			}

			data := buf.Bytes()
			b := target.Bounds()
			vs.frameID++
			sendFragmentedFrame(dc, vs.frameID, uint16(b.Dx()), uint16(b.Dy()), 1, data)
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

func downscaleRGBA(src *image.RGBA, dstW, dstH int) *image.RGBA {
	sb := src.Bounds()
	sw, sh := sb.Dx(), sb.Dy()
	if sw <= 0 || sh <= 0 || (sw == dstW && sh == dstH) {
		return src
	}
	dst := image.NewRGBA(image.Rect(0, 0, dstW, dstH))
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

var darwinAVScreenRe = regexp.MustCompile(`\[(\d+)\]\s+Capture screen\s+(\d+)`)

func detectDarwinAVFoundationScreenIndex(ffmpegBin string, displayIdx int) int {
	cmd := exec.Command(ffmpegBin, "-f", "avfoundation", "-list_devices", "true", "-i", "")
	out, _ := cmd.CombinedOutput()
	fallback := -1
	for _, line := range strings.Split(string(out), "\n") {
		m := darwinAVScreenRe.FindStringSubmatch(line)
		if len(m) == 3 {
			avIdx, err1 := strconv.Atoi(m[1])
			scNum, err2 := strconv.Atoi(m[2])
			if err1 == nil && err2 == nil {
				if fallback < 0 {
					fallback = avIdx
				}
				if scNum == displayIdx {
					return avIdx
				}
			}
		}
	}
	if fallback >= 0 {
		return fallback
	}
	return displayIdx
}

// runFFmpegH264 uses bundled or system ffmpeg to capture and stream H.264 Annex-B into the WebRTC VideoTrack.
func (vs *VideoStreamer) runFFmpegH264(ctx context.Context, sc ScreenDesc, cfg VideoConfig) error {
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

	var args []string
	fpsStr := strconv.Itoa(cfg.FPS)
	switch runtime.GOOS {
	case "windows":
		args = []string{
			"-f", "gdigrab",
			"-framerate", fpsStr,
			"-draw_mouse", "0",
			"-offset_x", strconv.Itoa(sc.X),
			"-offset_y", strconv.Itoa(sc.Y),
			"-video_size", fmt.Sprintf("%dx%d", sc.Width, sc.Height),
			"-i", "desktop",
		}
	case "darwin":
		avIdx := detectDarwinAVFoundationScreenIndex(ffmpegBin, cfg.Display)
		args = []string{
			"-f", "avfoundation",
			"-framerate", fpsStr,
			"-capture_cursor", "1",
			"-pix_fmt", "uyvy422",
			"-i", fmt.Sprintf("%d:none", avIdx),
		}
	default: // linux
		displayEnv := os.Getenv("DISPLAY")
		if displayEnv == "" {
			displayEnv = ":0.0"
		}
		args = []string{
			"-f", "x11grab",
			"-framerate", fpsStr,
			"-video_size", fmt.Sprintf("%dx%d", sc.Width, sc.Height),
			"-i", fmt.Sprintf("%s+%d,%d", displayEnv, sc.X, sc.Y),
		}
	}

	bitrate := "2500k"
	if cfg.Quality < 45 {
		bitrate = "800k"
	} else if cfg.Quality >= 85 && cfg.FPS >= 45 {
		bitrate = "10000k"
	} else if cfg.Quality > 75 || cfg.FPS >= 45 {
		bitrate = "5500k"
	}

	args = append(args,
		"-vf", fmt.Sprintf("scale=%d:%d,format=yuv420p", outW, outH),
		"-c:v", "libx264",
		"-preset", "ultrafast",
		"-tune", "zerolatency",
		"-profile:v", "baseline",
		"-level", "4.2",
		"-g", strconv.Itoa(cfg.FPS*2),
		"-keyint_min", strconv.Itoa(cfg.FPS),
		"-b:v", bitrate,
		"-maxrate", bitrate,
		"-bufsize", bitrate,
		"-x264-params", "repeat-headers=1",
		"-f", "h264",
		"pipe:1",
	)

	cmd := exec.CommandContext(ctx, ffmpegBin, args...)
	setHiddenProcAttr(cmd)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	var stderrBuf bytes.Buffer
	cmd.Stderr = &stderrBuf

	if err := cmd.Start(); err != nil {
		return err
	}
	defer func() {
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
		_ = cmd.Wait()
	}()

	vs.notifyInfo("h264", outW, outH, cfg.FPS)
	frameDur := time.Second / time.Duration(cfg.FPS)

	// Parse H.264 Annex-B NALUs and group SPS/PPS/IDR/slice per frame
	buf := make([]byte, 64*1024)
	var acc []byte
	var frameBuf bytes.Buffer

	flushFrame := func() error {
		if frameBuf.Len() == 0 {
			return nil
		}
		data := append([]byte(nil), frameBuf.Bytes()...)
		frameBuf.Reset()
		return vs.videoTrack.WriteSample(media.Sample{
			Data:     data,
			Duration: frameDur,
		})
	}

	for {
		n, readErr := stdout.Read(buf)
		if n > 0 {
			acc = append(acc, buf[:n]...)
			for {
				start := findStartCode(acc, 0)
				if start < 0 {
					break
				}
				next := findStartCode(acc, start+4)
				if next < 0 {
					break
				}
				nalu := acc[start:next]
				acc = acc[next:]
				nalType := naluType(nalu)
				frameBuf.Write(nalu)
				// Slice (1) or IDR (5) ends a frame
				if nalType == 1 || nalType == 5 {
					if err := flushFrame(); err != nil {
						return err
					}
				}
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
