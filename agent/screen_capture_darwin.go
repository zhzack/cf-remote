//go:build darwin

package main

import (
	"bytes"
	"errors"
	"fmt"
	"image"
	"image/draw"
	_ "image/jpeg"
	"log"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"time"
)

var (
	macScreenMu      sync.Mutex
	macScreens       []ScreenDesc
	macLastProbeTime time.Time
	macLastErrLogged string
)

func ListDisplays() []ScreenDesc {
	macScreenMu.Lock()
	if len(macScreens) > 0 && time.Since(macLastProbeTime) < 30*time.Second {
		out := append([]ScreenDesc(nil), macScreens...)
		macScreenMu.Unlock()
		return out
	}
	if len(macScreens) == 0 && time.Since(macLastProbeTime) < 5*time.Second {
		macScreenMu.Unlock()
		return nil
	}
	macLastProbeTime = time.Now()
	macScreenMu.Unlock()

	var detected []ScreenDesc
	for idx := 0; idx < 4; idx++ {
		img, err := CaptureDisplay(idx)
		if err != nil || img == nil {
			if idx == 0 && err != nil {
				msg := err.Error()
				macScreenMu.Lock()
				if macLastErrLogged != msg {
					macLastErrLogged = msg
					log.Printf("[MacScreen] capture failed: %s (hint: if Screen Recording is already toggled ON, click '-' to remove and '+' to re-add remote-agent in macOS Privacy & Security -> Screen Recording so TCC updates the binary signature)", msg)
				}
				macScreenMu.Unlock()
			}
			break
		}
		b := img.Bounds()
		detected = append(detected, ScreenDesc{
			Index:  idx,
			X:      0,
			Y:      0,
			Width:  b.Dx(),
			Height: b.Dy(),
		})
	}

	macScreenMu.Lock()
	macScreens = detected
	if len(detected) > 0 {
		macLastErrLogged = ""
	}
	macScreenMu.Unlock()
	return detected
}

func CaptureDisplay(index int) (*image.RGBA, error) {
	// Write to a temporary file rather than stdout `-`, which fails on newer macOS versions.
	f, err := os.CreateTemp("", "cfremote_cap_*.jpg")
	if err != nil {
		return nil, err
	}
	tmpPath := f.Name()
	_ = f.Close()
	defer os.Remove(tmpPath)

	args := []string{"-x", "-C", "-t", "jpg", "-D", strconv.Itoa(index + 1), tmpPath}
	cmd := exec.Command("/usr/sbin/screencapture", args...)
	out, err := cmd.CombinedOutput()
	if err != nil || fileSize(tmpPath) == 0 {
		if index == 0 {
			// Fallback without -D flag for single-display / compatibility
			cmd2 := exec.Command("/usr/sbin/screencapture", "-x", "-C", "-t", "jpg", tmpPath)
			out2, err2 := cmd2.CombinedOutput()
			if err2 != nil {
				detail := strings.TrimSpace(string(out2))
				if detail == "" {
					detail = strings.TrimSpace(string(out))
				}
				return nil, fmt.Errorf("%v (%s)", err2, detail)
			}
		} else {
			return nil, fmt.Errorf("%v (%s)", err, strings.TrimSpace(string(out)))
		}
	}
	data, err := os.ReadFile(tmpPath)
	if err != nil || len(data) == 0 {
		return nil, errors.New("empty screencapture output")
	}
	img, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	if rgba, ok := img.(*image.RGBA); ok {
		return rgba, nil
	}
	b := img.Bounds()
	rgba := image.NewRGBA(image.Rect(0, 0, b.Dx(), b.Dy()))
	draw.Draw(rgba, rgba.Bounds(), img, b.Min, draw.Src)
	return rgba, nil
}

func fileSize(p string) int64 {
	fi, err := os.Stat(p)
	if err != nil {
		return 0
	}
	return fi.Size()
}
