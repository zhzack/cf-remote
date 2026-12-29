//go:build darwin

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/draw"
	_ "image/jpeg"
	"os"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

var (
	macScreenMu      sync.Mutex
	macScreens       []ScreenDesc
	macLastProbeTime time.Time
	macDisplayResRe  = regexp.MustCompile(`(\d+)\s*x\s*(\d+)`)
)

// ListDisplays enumerates macOS displays via `system_profiler SPDisplaysDataType -json` (cached 60s),
// avoiding periodic Retina `/usr/sbin/screencapture` disk writes and Screen Recording probes while idle.
func ListDisplays() []ScreenDesc {
	macScreenMu.Lock()
	if !macLastProbeTime.IsZero() && time.Since(macLastProbeTime) < 60*time.Second {
		out := append([]ScreenDesc(nil), macScreens...)
		macScreenMu.Unlock()
		return out
	}
	macScreenMu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "/usr/sbin/system_profiler", "SPDisplaysDataType", "-json").Output()
	if err != nil {
		macScreenMu.Lock()
		cached := append([]ScreenDesc(nil), macScreens...)
		macLastProbeTime = time.Now()
		macScreenMu.Unlock()
		return cached
	}

	var parsed struct {
		SPDisplaysDataType []struct {
			Ndrvs []struct {
				UIRes string `json:"_spdisplays_resolution"`
				Res   string `json:"_spdisplays_pixels"`
				Main  string `json:"spdisplays_main"`
			} `json:"spdisplays_ndrvs"`
		} `json:"SPDisplaysDataType"`
	}
	if json.Unmarshal(out, &parsed) != nil {
		macScreenMu.Lock()
		cached := append([]ScreenDesc(nil), macScreens...)
		macLastProbeTime = time.Now()
		macScreenMu.Unlock()
		return cached
	}

	type rawDisp struct {
		w, h   int
		isMain bool
	}
	var rawList []rawDisp
	for _, gpu := range parsed.SPDisplaysDataType {
		for _, drv := range gpu.Ndrvs {
			spec := drv.UIRes
			if spec == "" {
				spec = drv.Res
			}
			m := macDisplayResRe.FindStringSubmatch(spec)
			if len(m) != 3 {
				continue
			}
			w, _ := strconv.Atoi(m[1])
			h, _ := strconv.Atoi(m[2])
			if w <= 0 || h <= 0 {
				continue
			}
			rawList = append(rawList, rawDisp{
				w:      w,
				h:      h,
				isMain: strings.EqualFold(drv.Main, "spdisplays_yes"),
			})
		}
	}

	// Ensure main display comes first (index 0) so logical origin (0,0) matches macOS main display
	ordered := make([]rawDisp, 0, len(rawList))
	for _, d := range rawList {
		if d.isMain {
			ordered = append(ordered, d)
		}
	}
	for _, d := range rawList {
		if !d.isMain {
			ordered = append(ordered, d)
		}
	}

	detected := make([]ScreenDesc, 0, len(ordered))
	offsetX := 0
	for i, d := range ordered {
		detected = append(detected, ScreenDesc{
			Index:  i,
			X:      offsetX,
			Y:      0,
			Width:  d.w,
			Height: d.h,
		})
		offsetX += d.w
	}

	macScreenMu.Lock()
	macScreens = detected
	macLastProbeTime = time.Now()
	macScreenMu.Unlock()
	return append([]ScreenDesc(nil), detected...)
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
