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
)

var (
	macScreenOnce sync.Once
	macScreens    []ScreenDesc
)

func ListDisplays() []ScreenDesc {
	macScreenOnce.Do(func() {
		img, err := CaptureDisplay(0)
		if err == nil && img != nil {
			b := img.Bounds()
			macScreens = []ScreenDesc{{
				Index:  0,
				X:      0,
				Y:      0,
				Width:  b.Dx(),
				Height: b.Dy(),
			}}
		}
	})
	return macScreens
}

func CaptureDisplay(index int) (*image.RGBA, error) {
	// Zero-CGO macOS capture using built-in screencapture utility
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
