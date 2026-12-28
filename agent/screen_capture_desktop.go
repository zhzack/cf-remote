//go:build windows || linux

package main

import (
	"errors"
	"image"
	"os"
	"runtime"

	"github.com/kbinani/screenshot"
)

func ListDisplays() []ScreenDesc {
	if runtime.GOOS == "linux" && os.Getenv("DISPLAY") == "" {
		return nil
	}
	n := screenshot.NumActiveDisplays()
	if n <= 0 {
		return nil
	}
	out := make([]ScreenDesc, 0, n)
	for i := 0; i < n; i++ {
		b := screenshot.GetDisplayBounds(i)
		if b.Dx() <= 0 || b.Dy() <= 0 {
			continue
		}
		out = append(out, ScreenDesc{
			Index:  i,
			X:      b.Min.X,
			Y:      b.Min.Y,
			Width:  b.Dx(),
			Height: b.Dy(),
		})
	}
	return out
}

func CaptureDisplay(index int) (*image.RGBA, error) {
	if runtime.GOOS == "linux" && os.Getenv("DISPLAY") == "" {
		return nil, errors.New("no X11 display")
	}
	n := screenshot.NumActiveDisplays()
	if n <= 0 {
		return nil, errors.New("no active display")
	}
	if index < 0 || index >= n {
		index = 0
	}
	return screenshot.CaptureDisplay(index)
}
