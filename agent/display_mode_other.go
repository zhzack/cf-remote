//go:build !windows

package main

import (
	"fmt"
	"math"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"sync"
)

type xrandrOutputInfo struct {
	name    string
	current string
	modes   []string
}

var (
	dispOtherMu        sync.Mutex
	savedXrandrOrig    = make(map[string]string) // output name -> original WxH mode
)

func parseXrandrOutputs(out string) []xrandrOutputInfo {
	var outputs []xrandrOutputInfo
	var cur *xrandrOutputInfo
	for _, rawLine := range strings.Split(out, "\n") {
		line := strings.TrimRight(rawLine, "\r")
		if line == "" || strings.HasPrefix(line, "Screen ") {
			continue
		}
		if !strings.HasPrefix(line, " ") && !strings.HasPrefix(line, "\t") {
			fields := strings.Fields(line)
			if len(fields) >= 2 && fields[1] == "connected" {
				outputs = append(outputs, xrandrOutputInfo{name: fields[0]})
				cur = &outputs[len(outputs)-1]
			} else {
				cur = nil
			}
			continue
		}
		if cur == nil {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) == 0 {
			continue
		}
		mode := fields[0]
		if _, _, ok := parseWxH(mode); !ok {
			continue
		}
		cur.modes = append(cur.modes, mode)
		if strings.Contains(line, "*") && cur.current == "" {
			cur.current = mode
		}
	}
	return outputs
}

func parseWxH(s string) (int, int, bool) {
	parts := strings.Split(s, "x")
	if len(parts) != 2 {
		return 0, 0, false
	}
	w, err1 := strconv.Atoi(parts[0])
	h, err2 := strconv.Atoi(parts[1])
	if err1 != nil || err2 != nil || w <= 0 || h <= 0 {
		return 0, 0, false
	}
	return w, h, true
}

// SetPhysicalDisplayMode switches physical display resolution on Linux X11 via xrandr
// with original-mode snapshotting. On Wayland/macOS it recommends the instant stream downscaler.
func SetPhysicalDisplayMode(displayIdx, width, height int) (actualW, actualH int, err error) {
	if width <= 0 || height <= 0 {
		return 0, 0, fmt.Errorf("invalid target resolution %dx%d", width, height)
	}

	if runtime.GOOS != "linux" {
		return 0, 0, fmt.Errorf("physical display mode switching is not supported on %s; use the instant stream resolution downscaler (540p/720p/1080p) instead", runtime.GOOS)
	}

	if osNativeIsWayland() || os.Getenv("DISPLAY") == "" {
		return 0, 0, fmt.Errorf("physical display mode switching is not available on Wayland; use the instant stream resolution downscaler (540p/720p/1080p) instead")
	}

	if _, lookErr := exec.LookPath("xrandr"); lookErr != nil {
		return 0, 0, fmt.Errorf("xrandr not found in PATH; use the instant stream resolution downscaler (540p/720p/1080p) instead")
	}

	dispOtherMu.Lock()
	defer dispOtherMu.Unlock()

	rawOut, qErr := exec.Command("xrandr", "--query").Output()
	if qErr != nil {
		return 0, 0, fmt.Errorf("xrandr --query failed: %v", qErr)
	}

	outputs := parseXrandrOutputs(string(rawOut))
	if len(outputs) == 0 {
		return 0, 0, fmt.Errorf("no connected X11 displays found via xrandr")
	}
	if displayIdx < 0 || displayIdx >= len(outputs) {
		displayIdx = 0
	}
	target := outputs[displayIdx]
	if len(target.modes) == 0 {
		return 0, 0, fmt.Errorf("no xrandr modes available for output %s", target.name)
	}

	targetAspect := float64(width) / float64(height)
	chosenMode := ""
	chosenW, chosenH := 0, 0
	bestAspectDiff := math.MaxFloat64
	bestDist := math.MaxFloat64

	for _, m := range target.modes {
		mw, mh, ok := parseWxH(m)
		if !ok {
			continue
		}
		if mw == width && mh == height {
			chosenMode = m
			chosenW, chosenH = mw, mh
			break
		}
		aspectDiff := math.Abs(float64(mw)/float64(mh) - targetAspect)
		dist := math.Abs(float64(mw-width)) + math.Abs(float64(mh-height))
		const aspectEps = 0.03
		if chosenMode == "" || aspectDiff+aspectEps < bestAspectDiff || (math.Abs(aspectDiff-bestAspectDiff) <= aspectEps && dist < bestDist) {
			chosenMode = m
			chosenW, chosenH = mw, mh
			bestAspectDiff = aspectDiff
			bestDist = dist
		}
	}

	if chosenMode == "" {
		return 0, 0, fmt.Errorf("no matching xrandr mode found for %dx%d", width, height)
	}

	if cmdOut, runErr := exec.Command("xrandr", "--output", target.name, "--mode", chosenMode).CombinedOutput(); runErr != nil {
		return 0, 0, fmt.Errorf("xrandr --output %s --mode %s failed: %v (%s)", target.name, chosenMode, runErr, strings.TrimSpace(string(cmdOut)))
	}

	if _, exists := savedXrandrOrig[target.name]; !exists && target.current != "" {
		savedXrandrOrig[target.name] = target.current
	}

	return chosenW, chosenH, nil
}

// GetPhysicalDisplayInfo returns current and native display dimensions for non-Windows hosts.
func GetPhysicalDisplayInfo(displayIdx int) (curW, curH, nativeW, nativeH int) {
	screens := ListDisplays()
	if len(screens) == 0 {
		return 0, 0, 0, 0
	}
	if displayIdx < 0 || displayIdx >= len(screens) {
		displayIdx = 0
	}
	curW, curH = screens[displayIdx].Width, screens[displayIdx].Height
	nativeW, nativeH = curW, curH
	return curW, curH, nativeW, nativeH
}

// RestorePhysicalDisplayMode restores any X11 displays switched via xrandr to their original mode.
func RestorePhysicalDisplayMode() (restored bool, err error) {
	dispOtherMu.Lock()
	defer dispOtherMu.Unlock()

	if len(savedXrandrOrig) == 0 {
		return false, nil
	}

	var firstErr error
	anyRestored := false
	for output, origMode := range savedXrandrOrig {
		if out, runErr := exec.Command("xrandr", "--output", output, "--mode", origMode).CombinedOutput(); runErr != nil {
			if firstErr == nil {
				firstErr = fmt.Errorf("xrandr restore %s -> %s failed: %v (%s)", output, origMode, runErr, strings.TrimSpace(string(out)))
			}
		} else {
			delete(savedXrandrOrig, output)
			anyRestored = true
		}
	}
	if firstErr != nil {
		return anyRestored, firstErr
	}
	return anyRestored, nil
}
