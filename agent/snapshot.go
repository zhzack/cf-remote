package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/jpeg"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

type SnapshotReq struct {
	Display  int  `json:"display"`
	Width    int  `json:"width"`
	MaxWidth int  `json:"max_width,omitempty"`
	Quality  int  `json:"quality"`
	Force    bool `json:"force,omitempty"`
}

type SnapshotRes struct {
	OK               bool          `json:"ok"`
	HasDisplay       bool          `json:"has_display"`
	Width            int           `json:"width,omitempty"`
	Height           int           `json:"height,omitempty"`
	JPEGB64          string        `json:"jpeg_b64,omitempty"`
	Hardware         *HardwareInfo `json:"hardware,omitempty"`
	Cached           bool          `json:"cached,omitempty"`
	SkippedBusy      bool          `json:"skipped_busy,omitempty"`
	PreferLiveStream bool          `json:"prefer_live_stream,omitempty"`
	BusyReason       string        `json:"busy_reason,omitempty"`
	Method           string        `json:"method,omitempty"`
	TS               int64         `json:"ts"`
	Error            string        `json:"error,omitempty"`
}

type cachedSnapEntry struct {
	jpegB64 string
	width   int
	height  int
	method  string
	ts      time.Time
}

var (
	snapMu       sync.Mutex
	snapCache    = make(map[string]cachedSnapEntry)
	snapHwMu     sync.Mutex
	snapHwCached *HardwareInfo
	snapHwTime   time.Time
)

const (
	snapFreshCacheTTL = 3 * time.Second
	snapBusyCacheTTL  = 60 * time.Second
	snapHwCacheTTL    = 15 * time.Second
)

func getCachedHardwareInfo() *HardwareInfo {
	snapHwMu.Lock()
	if snapHwCached != nil && time.Since(snapHwTime) < snapHwCacheTTL {
		hw := *snapHwCached
		snapHwMu.Unlock()
		return &hw
	}
	snapHwMu.Unlock()

	hw := CollectHardwareInfo()
	if hw != nil {
		snapHwMu.Lock()
		cp := *hw
		snapHwCached = &cp
		snapHwTime = time.Now()
		snapHwMu.Unlock()
	}
	return hw
}

func detectHostBusyReason(hw *HardwareInfo) string {
	if globalActivePeerSessions.Load() > 0 {
		return "活跃远程会话中，已暂停后台抓图"
	}
	if hw != nil {
		if hw.CPUUsagePct >= 85 {
			return fmt.Sprintf("CPU 负载较高 (%.0f%%)，已自动避让抓图", hw.CPUUsagePct)
		}
		for _, g := range hw.GPUs {
			if g.UtilPct >= 80 {
				return fmt.Sprintf("GPU 负载较高 (%.0f%%)，已自动避让抓图", g.UtilPct)
			}
		}
	}
	return ""
}

func isLinuxWaylandSession() bool {
	if runtime.GOOS != "linux" {
		return false
	}
	return strings.EqualFold(os.Getenv("XDG_SESSION_TYPE"), "wayland") || os.Getenv("WAYLAND_DISPLAY") != ""
}

func HandleSnapshot(reqID string, rawPayload json.RawMessage, sendSig func(SignalMessage)) {
	reply := func(res SnapshotRes) {
		sendSig(SignalMessage{
			Type:    "snapshot_res",
			ReqID:   reqID,
			Payload: mustJSON(res),
		})
	}

	var req SnapshotReq
	if len(rawPayload) > 0 {
		_ = json.Unmarshal(rawPayload, &req)
	}

	targetW := req.Width
	if targetW <= 0 {
		targetW = req.MaxWidth
	}
	if targetW <= 0 {
		targetW = 480
	}
	if targetW < 64 {
		targetW = 64
	}
	if targetW > 640 {
		targetW = 640
	}

	quality := req.Quality
	if quality <= 0 {
		quality = 55
	}
	if quality < 20 {
		quality = 20
	}
	if quality > 95 {
		quality = 95
	}

	hw := getCachedHardwareInfo()
	screens := ListDisplays()
	now := time.Now()
	if len(screens) == 0 {
		reply(SnapshotRes{
			OK:         true,
			HasDisplay: false,
			Hardware:   hw,
			TS:         now.UnixMilli(),
		})
		return
	}

	dispIdx := req.Display
	if dispIdx < 0 || dispIdx >= len(screens) {
		dispIdx = 0
	}
	cacheKey := fmt.Sprintf("%d:%d", dispIdx, targetW)

	// 1. Short 3s cache avoids redundant captures across tabs / rapid refreshes.
	snapMu.Lock()
	cached, hasCached := snapCache[cacheKey]
	snapMu.Unlock()
	if !req.Force && hasCached && time.Since(cached.ts) < snapFreshCacheTTL {
		reply(SnapshotRes{
			OK:         true,
			HasDisplay: true,
			Width:      cached.width,
			Height:     cached.height,
			JPEGB64:    cached.jpegB64,
			Hardware:   hw,
			Cached:     true,
			Method:     cached.method,
			TS:         cached.ts.UnixMilli(),
		})
		return
	}

	// 2. Performance protection: skip background polling when host is gaming/rendering/streaming.
	if !req.Force {
		if busyReason := detectHostBusyReason(hw); busyReason != "" {
			res := SnapshotRes{
				OK:          true,
				HasDisplay:  true,
				Hardware:    hw,
				SkippedBusy: true,
				BusyReason:  busyReason,
				TS:          now.UnixMilli(),
			}
			if hasCached && time.Since(cached.ts) < snapBusyCacheTTL {
				res.Width = cached.width
				res.Height = cached.height
				res.JPEGB64 = cached.jpegB64
				res.Cached = true
				res.Method = cached.method
				res.TS = cached.ts.UnixMilli()
			}
			reply(res)
			return
		}
	}

	// 3. Linux Wayland cannot be captured cleanly by legacy x11grab; recommend low-FPS hardware WebRTC preview.
	if isLinuxWaylandSession() {
		reply(SnapshotRes{
			OK:               true,
			HasDisplay:       true,
			PreferLiveStream: true,
			BusyReason:       "Ubuntu Wayland 桌面请使用「实况预览」复用原生硬件桌面流",
			Hardware:         hw,
			Method:           "wayland-live",
			TS:               now.UnixMilli(),
		})
		return
	}

	saveAndReply := func(jpegBytes []byte, w, h int, method string) {
		b64 := base64.StdEncoding.EncodeToString(jpegBytes)
		ts := time.Now()
		snapMu.Lock()
		snapCache[cacheKey] = cachedSnapEntry{
			jpegB64: b64,
			width:   w,
			height:  h,
			method:  method,
			ts:      ts,
		}
		snapMu.Unlock()
		reply(SnapshotRes{
			OK:         true,
			HasDisplay: true,
			Width:      w,
			Height:     h,
			JPEGB64:    b64,
			Hardware:   hw,
			Method:     method,
			TS:         ts.UnixMilli(),
		})
	}

	// 4. Windows ZERO-FLICKER priority: DXGI Desktop Duplication (ddagrab) FIRST!
	// Never call legacy GDI BitBlt (CaptureDisplay) as primary on Windows because BitBlt breaks
	// DWM Multi-Plane Overlay / HDR / 160Hz Direct Flip and causes visible screen flicker.
	var capErr error
	if runtime.GOOS == "windows" && HasFFmpeg() {
		jpegBytes, w, h, ffErr := captureSnapshotViaFFmpeg(screens[dispIdx], dispIdx, targetW, quality)
		if ffErr == nil && len(jpegBytes) > 0 {
			saveAndReply(jpegBytes, w, h, "dxgi-ddagrab")
			return
		}
		capErr = ffErr
	}

	// 5. Native CaptureDisplay fallback (macOS / Linux X11 / Windows non-DDA fallback)
	img, nativeErr := CaptureDisplay(dispIdx)
	if nativeErr == nil && img != nil {
		b := img.Bounds()
		sw, sh := b.Dx(), b.Dy()
		dstW, dstH := sw, sh
		if sw > targetW && sw > 0 && sh > 0 {
			dstW = targetW
			dstH = sh * targetW / sw
			if dstH < 1 {
				dstH = 1
			}
		}
		var target image.Image = img
		if dstW != sw || dstH != sh {
			target = downscaleRGBAInto(img, dstW, dstH, nil)
		}
		var buf bytes.Buffer
		if encErr := jpeg.Encode(&buf, target, &jpeg.Options{Quality: quality}); encErr == nil {
			method := runtime.GOOS + "-native"
			if runtime.GOOS == "windows" {
				method = "gdi-fallback"
			}
			saveAndReply(buf.Bytes(), dstW, dstH, method)
			return
		} else {
			nativeErr = encErr
		}
	}

	// 6. Non-Windows ffmpeg fallback
	if runtime.GOOS != "windows" && HasFFmpeg() {
		jpegBytes, w, h, ffErr := captureSnapshotViaFFmpeg(screens[dispIdx], dispIdx, targetW, quality)
		if ffErr == nil && len(jpegBytes) > 0 {
			saveAndReply(jpegBytes, w, h, "ffmpeg")
			return
		}
		if nativeErr == nil {
			nativeErr = ffErr
		}
	}

	if capErr == nil {
		capErr = nativeErr
	}
	errMsg := "snapshot capture failed"
	if capErr != nil {
		errMsg = capErr.Error()
	}
	reply(SnapshotRes{
		OK:         false,
		HasDisplay: true,
		Hardware:   hw,
		TS:         time.Now().UnixMilli(),
		Error:      errMsg,
	})
}

func captureSnapshotViaFFmpeg(sc ScreenDesc, dispIdx, targetW, quality int) ([]byte, int, int, error) {
	ffmpegBin := ResolveFFmpegPath()
	if ffmpegBin == "" {
		return nil, 0, 0, errors.New("ffmpeg unavailable")
	}

	qscale := 31 - (quality*29)/100
	if qscale < 2 {
		qscale = 2
	}
	if qscale > 28 {
		qscale = 28
	}

	scaleExpr := fmt.Sprintf("scale='min(iw,%d)':-2:flags=fast_bilinear", targetW)
	args := []string{"-hide_banner", "-loglevel", "error"}

	switch runtime.GOOS {
	case "windows":
		useDDA, _ := detectWindowsFFmpegCaps(ffmpegBin)
		if useDDA {
			args = append(args,
				"-init_hw_device", "d3d11va",
				"-filter_complex", fmt.Sprintf("ddagrab=output_idx=%d:framerate=10:draw_mouse=1,hwdownload,format=bgra,%s", dispIdx, scaleExpr),
			)
		} else {
			return nil, 0, 0, errors.New("ddagrab unavailable")
		}
	case "linux":
		displayEnv := os.Getenv("DISPLAY")
		if displayEnv == "" {
			displayEnv = ":0.0"
		}
		args = append(args,
			"-f", "x11grab",
			"-video_size", fmt.Sprintf("%dx%d", sc.Width, sc.Height),
			"-i", fmt.Sprintf("%s+%d,%d", displayEnv, sc.X, sc.Y),
			"-vf", scaleExpr,
		)
	case "darwin":
		args = append(args,
			"-f", "avfoundation",
			"-i", fmt.Sprintf("%d:none", dispIdx+1),
			"-vf", scaleExpr,
		)
	default:
		return nil, 0, 0, fmt.Errorf("ffmpeg snapshot unsupported on %s", runtime.GOOS)
	}

	args = append(args, "-frames:v", "1", "-q:v", strconv.Itoa(qscale), "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1")

	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, ffmpegBin, args...)
	setHiddenProcAttr(cmd)

	var outBuf bytes.Buffer
	stderrBuf := &cappedBuffer{max: maxStderrBytes}
	cmd.Stdout = &outBuf
	cmd.Stderr = stderrBuf

	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderrBuf.String())
		if msg != "" {
			return nil, 0, 0, fmt.Errorf("%v: %s", err, msg)
		}
		return nil, 0, 0, err
	}

	raw := outBuf.Bytes()
	if len(raw) == 0 {
		return nil, 0, 0, errors.New("ffmpeg produced empty jpeg")
	}

	cfg, err := jpeg.DecodeConfig(bytes.NewReader(raw))
	if err != nil {
		return raw, targetW, 0, nil
	}
	return raw, cfg.Width, cfg.Height, nil
}
