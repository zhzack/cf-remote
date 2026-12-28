//go:build darwin

package main

import (
	"bytes"
	"errors"
	"image"
	"image/draw"
	_ "image/jpeg"
	"os/exec"
	"sync"
	"time"
)

var (
	macScreenMu      sync.Mutex
	macScreens       []ScreenDesc
	macLastProbeTime time.Time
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

	img, err := CaptureDisplay(0)
	if err == nil && img != nil {
		b := img.Bounds()
		sc := []ScreenDesc{{
			Index:  0,
			X:      0,
			Y:      0,
			Width:  b.Dx(),
			Height: b.Dy(),
		}}
		macScreenMu.Lock()
		macScreens = sc
		macScreenMu.Unlock()
		return sc
	}
	return nil
}

func CaptureDisplay(index int) (*image.RGBA, error) {
	cmd := exec.Command("screencapture", "-x", "-t", "jpg", "-")
	data, err := cmd.Output()
	if err != nil {
		return nil, err
	}
	if len(data) == 0 {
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
