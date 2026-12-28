//go:build windows || linux

package main

import (
	"errors"
	"image"
	"os"
	"path/filepath"
	"runtime"
	"sync"

	"github.com/kbinani/screenshot"
)

var linuxDisplayOnce sync.Once

// ensureLinuxDisplay auto-discovers an active X11 display and XAUTHORITY when running under systemd on Ubuntu desktop.
func ensureLinuxDisplay() bool {
	if runtime.GOOS != "linux" {
		return true
	}
	linuxDisplayOnce.Do(func() {
		if os.Getenv("DISPLAY") == "" {
			for _, sock := range []struct {
				path string
				disp string
			}{
				{"/tmp/.X11-unix/X0", ":0"},
				{"/tmp/.X11-unix/X1", ":1"},
			} {
				if _, err := os.Stat(sock.path); err == nil {
					_ = os.Setenv("DISPLAY", sock.disp)
					break
				}
			}
		}
		if os.Getenv("DISPLAY") != "" && os.Getenv("XAUTHORITY") == "" {
			candidates := []string{}
			if matches, err := filepath.Glob("/run/user/*/gdm/Xauthority"); err == nil {
				candidates = append(candidates, matches...)
			}
			if matches, err := filepath.Glob("/home/*/.Xauthority"); err == nil {
				candidates = append(candidates, matches...)
			}
			candidates = append(candidates, "/root/.Xauthority")
			for _, c := range candidates {
				if st, err := os.Stat(c); err == nil && !st.IsDir() {
					_ = os.Setenv("XAUTHORITY", c)
					break
				}
			}
		}
	})
	return os.Getenv("DISPLAY") != ""
}

func ListDisplays() []ScreenDesc {
	if !ensureLinuxDisplay() {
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
	if !ensureLinuxDisplay() {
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
