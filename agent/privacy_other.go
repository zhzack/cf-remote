//go:build !windows

package main

import (
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"sync"
)

var (
	privOtherMu     sync.Mutex
	privOtherActive bool
)

func osNativeIsWayland() bool {
	if os.Getenv("WAYLAND_DISPLAY") != "" {
		return true
	}
	return strings.EqualFold(os.Getenv("XDG_SESSION_TYPE"), "wayland")
}

// SetPrivacyMode toggles display blanking/sleep on Linux X11 (xset DPMS) and macOS (pmset).
func SetPrivacyMode(enabled bool) (mode string, err error) {
	privOtherMu.Lock()
	defer privOtherMu.Unlock()

	switch runtime.GOOS {
	case "linux":
		display := os.Getenv("DISPLAY")
		if osNativeIsWayland() || display == "" {
			if !enabled {
				privOtherActive = false
				return "off", nil
			}
			return "", fmt.Errorf("privacy screen requires an X11 session with xset; Wayland compositors do not allow user-space black curtains or DPMS overrides")
		}
		if _, lookErr := exec.LookPath("xset"); lookErr != nil {
			if !enabled {
				privOtherActive = false
				return "off", nil
			}
			return "", fmt.Errorf("privacy screen requires xset (not found in PATH) on Linux X11")
		}
		if enabled {
			if out, runErr := exec.Command("xset", "dpms", "force", "off").CombinedOutput(); runErr != nil {
				return "", fmt.Errorf("xset dpms force off failed: %v (%s)", runErr, strings.TrimSpace(string(out)))
			}
			privOtherActive = true
			return "xset-dpms", nil
		}
		if out, runErr := exec.Command("xset", "dpms", "force", "on").CombinedOutput(); runErr != nil {
			privOtherActive = false
			return "off", fmt.Errorf("xset dpms force on failed: %v (%s)", runErr, strings.TrimSpace(string(out)))
		}
		privOtherActive = false
		return "off", nil

	case "darwin":
		if enabled {
			if out, runErr := exec.Command("pmset", "displaysleepnow").CombinedOutput(); runErr != nil {
				return "", fmt.Errorf("pmset displaysleepnow failed (macOS privacy screen has OS-level display sleep limitations): %v (%s)", runErr, strings.TrimSpace(string(out)))
			}
			privOtherActive = true
			return "pmset-sleep", nil
		}
		_ = exec.Command("caffeinate", "-u", "-t", "2").Run()
		privOtherActive = false
		return "off", nil

	default:
		if !enabled {
			privOtherActive = false
			return "off", nil
		}
		return "", fmt.Errorf("privacy screen is not supported on %s", runtime.GOOS)
	}
}

// CleanupPrivacyMode restores the display if privacy mode was activated.
func CleanupPrivacyMode() {
	privOtherMu.Lock()
	active := privOtherActive
	privOtherMu.Unlock()
	if active {
		_, _ = SetPrivacyMode(false)
	}
}
