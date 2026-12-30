//go:build !windows

package main

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"runtime"
	"time"
)

func GetClipboardText() (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	switch runtime.GOOS {
	case "darwin":
		out, err := exec.CommandContext(ctx, "/usr/bin/pbpaste").Output()
		if err != nil {
			return "", err
		}
		return string(out), nil
	case "linux":
		if os.Getenv("WAYLAND_DISPLAY") != "" {
			if bin, err := exec.LookPath("wl-paste"); err == nil {
				out, err := exec.CommandContext(ctx, bin, "-n").Output()
				if err == nil {
					return string(out), nil
				}
			}
		}
		if bin, err := exec.LookPath("xclip"); err == nil {
			out, err := exec.CommandContext(ctx, bin, "-o", "-selection", "clipboard").Output()
			if err == nil {
				return string(out), nil
			}
		}
		if bin, err := exec.LookPath("xsel"); err == nil {
			out, err := exec.CommandContext(ctx, bin, "-ob").Output()
			if err == nil {
				return string(out), nil
			}
		}
		if bin, err := exec.LookPath("wl-paste"); err == nil {
			out, err := exec.CommandContext(ctx, bin, "-n").Output()
			if err == nil {
				return string(out), nil
			}
		}
		return "", errors.New("no clipboard reader found (wl-paste/xclip/xsel)")
	default:
		return "", errors.New("clipboard read unsupported on " + runtime.GOOS)
	}
}
