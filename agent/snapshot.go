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
	"time"
)

type SnapshotReq struct {
	Display int `json:"display"`
	Width   int `json:"width"`
	Quality int `json:"quality"`
}

type SnapshotRes struct {
	OK         bool          `json:"ok"`
	HasDisplay bool          `json:"has_display"`
	Width      int           `json:"width,omitempty"`
	Height     int           `json:"height,omitempty"`
	JPEGB64    string        `json:"jpeg_b64,omitempty"`
	Hardware   *HardwareInfo `json:"hardware,omitempty"`
	TS         int64         `json:"ts"`
	Error      string        `json:"error,omitempty"`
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

	screens := ListDisplays()
	nowMS := time.Now().UnixMilli()
	if len(screens) == 0 {
		reply(SnapshotRes{
			OK:         true,
			HasDisplay: false,
			Hardware:   CollectSysInfo().Hardware,
			TS:         nowMS,
		})
		return
	}

	dispIdx := req.Display
	if dispIdx < 0 || dispIdx >= len(screens) {
		dispIdx = 0
	}

	img, capErr := CaptureDisplay(dispIdx)
	if capErr == nil && img != nil {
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
			reply(SnapshotRes{
				OK:         true,
				HasDisplay: true,
				Width:      dstW,
				Height:     dstH,
				JPEGB64:    base64.StdEncoding.EncodeToString(buf.Bytes()),
				Hardware:   CollectHardwareInfo(),
				TS:         time.Now().UnixMilli(),
			})
			return
		} else {
			capErr = encErr
		}
	}

	// Graceful fallback to 1-frame ffmpeg grab if CaptureDisplay failed and ffmpeg is available
	if HasFFmpeg() {
		jpegBytes, w, h, ffErr := captureSnapshotViaFFmpeg(screens[dispIdx], dispIdx, targetW, quality)
		if ffErr == nil && len(jpegBytes) > 0 {
			reply(SnapshotRes{
				OK:         true,
				HasDisplay: true,
				Width:      w,
				Height:     h,
				JPEGB64:    base64.StdEncoding.EncodeToString(jpegBytes),
				Hardware:   CollectHardwareInfo(),
				TS:         time.Now().UnixMilli(),
			})
			return
		}
		if capErr == nil {
			capErr = ffErr
		} else if ffErr != nil {
			capErr = fmt.Errorf("capture failed (%v); ffmpeg fallback failed (%v)", capErr, ffErr)
		}
	}

	errMsg := "snapshot capture failed"
	if capErr != nil {
		errMsg = capErr.Error()
	}
	reply(SnapshotRes{
		OK:         false,
		HasDisplay: true,
		Hardware:   CollectHardwareInfo(),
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

	scaleExpr := fmt.Sprintf("scale='min(iw,%d)':-2", targetW)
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
			args = append(args,
				"-f", "gdigrab",
				"-offset_x", strconv.Itoa(sc.X),
				"-offset_y", strconv.Itoa(sc.Y),
				"-video_size", fmt.Sprintf("%dx%d", sc.Width, sc.Height),
				"-i", "desktop",
				"-vf", scaleExpr,
			)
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
			"-capture_cursor", "1",
			"-i", fmt.Sprintf("%d:none", dispIdx+1),
			"-vf", scaleExpr,
		)
	default:
		return nil, 0, 0, fmt.Errorf("ffmpeg snapshot unsupported on %s", runtime.GOOS)
	}

	args = append(args,
		"-frames:v", "1",
		"-f", "image2pipe",
		"-vcodec", "mjpeg",
		"-q:v", strconv.Itoa(qscale),
		"-",
	)

	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, ffmpegBin, args...)
	setHiddenProcAttr(cmd)
	var stdout bytes.Buffer
	var stderr cappedBuffer
	stderr.max = 2048
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	if err := cmd.Run(); err != nil {
		detail := strings.TrimSpace(stderr.String())
		if detail != "" {
			return nil, 0, 0, fmt.Errorf("%v: %s", err, detail)
		}
		return nil, 0, 0, err
	}

	data := stdout.Bytes()
	if len(data) == 0 {
		return nil, 0, 0, errors.New("empty ffmpeg snapshot output")
	}
	cfg, err := jpeg.DecodeConfig(bytes.NewReader(data))
	if err != nil {
		return data, targetW, 0, nil
	}
	return data, cfg.Width, cfg.Height, nil
}
