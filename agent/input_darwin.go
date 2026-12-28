//go:build darwin

package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

var (
	macLogicalMu   sync.Mutex
	macLogicalW    int
	macLogicalH    int
	macLogicalAt   time.Time
	macCliclickBin string
	macCliclickSet bool
	macResRe       = regexp.MustCompile(`(\d+)\s*x\s*(\d+)`)
)

func findCliclick() string {
	macLogicalMu.Lock()
	defer macLogicalMu.Unlock()
	if macCliclickSet {
		return macCliclickBin
	}
	macCliclickSet = true
	if p, err := exec.LookPath("cliclick"); err == nil {
		macCliclickBin = p
		return p
	}
	for _, cand := range []string{"/opt/homebrew/bin/cliclick", "/usr/local/bin/cliclick"} {
		if _, err := os.Stat(cand); err == nil {
			macCliclickBin = cand
			return cand
		}
	}
	return ""
}

// getMacLogicalBounds reads display logical resolution via system_profiler (zero AppleEvents/Finder TCC prompts!).
func getMacLogicalBounds() (int, int) {
	macLogicalMu.Lock()
	if macLogicalW > 0 && macLogicalH > 0 && time.Since(macLogicalAt) < 60*time.Second {
		w, h := macLogicalW, macLogicalH
		macLogicalMu.Unlock()
		return w, h
	}
	macLogicalMu.Unlock()

	out, err := exec.Command("/usr/sbin/system_profiler", "SPDisplaysDataType", "-json").Output()
	if err == nil {
		var parsed struct {
			SPDisplaysDataType []struct {
				Ndrvs []struct {
					UIRes string `json:"_spdisplays_resolution"`
					Res   string `json:"_spdisplays_pixels"`
				} `json:"spdisplays_ndrvs"`
			} `json:"SPDisplaysDataType"`
		}
		if json.Unmarshal(out, &parsed) == nil {
			for _, gpu := range parsed.SPDisplaysDataType {
				for _, drv := range gpu.Ndrvs {
					raw := drv.UIRes
					if raw == "" {
						raw = drv.Res
					}
					if m := macResRe.FindStringSubmatch(raw); len(m) == 3 {
						w, _ := strconv.Atoi(m[1])
						h, _ := strconv.Atoi(m[2])
						if w > 0 && h > 0 {
							macLogicalMu.Lock()
							macLogicalW = w
							macLogicalH = h
							macLogicalAt = time.Now()
							macLogicalMu.Unlock()
							return w, h
						}
					}
				}
			}
		}
	}
	return 0, 0
}

func resolveMacPoint(displayIdx int, nx, ny float64) (int, int) {
	w, h := getMacLogicalBounds()
	if w <= 0 || h <= 0 {
		screens := ListDisplays()
		w, h = 1920, 1080
		if len(screens) > 0 {
			if displayIdx < 0 || displayIdx >= len(screens) {
				displayIdx = 0
			}
			w = screens[displayIdx].Width
			h = screens[displayIdx].Height
		}
	}
	x := int(nx * float64(w))
	y := int(ny * float64(h))
	return x, y
}

func InjectMouseMove(displayIdx int, nx, ny float64) {
	if bin := findCliclick(); bin != "" {
		x, y := resolveMacPoint(displayIdx, nx, ny)
		_ = exec.Command(bin, fmt.Sprintf("m:%d,%d", x, y)).Run()
	}
}

func InjectMouseButton(displayIdx int, btn string, down bool, nx, ny float64) {
	if bin := findCliclick(); bin != "" {
		x, y := resolveMacPoint(displayIdx, nx, ny)
		switch btn {
		case "right":
			if down {
				_ = exec.Command(bin, fmt.Sprintf("rc:%d,%d", x, y)).Run()
			}
		default:
			if down {
				_ = exec.Command(bin, fmt.Sprintf("dd:%d,%d", x, y)).Run()
			} else {
				_ = exec.Command(bin, fmt.Sprintf("du:%d,%d", x, y)).Run()
			}
		}
	}
}

func InjectMouseWheel(dx, dy int) {
	// Optional on macOS
}

// Use cliclick instead of osascript/System Events so macOS NEVER pops up kTCCServiceAppleEvents dialogs!
func InjectKey(code, key string, down bool) {
	if !down {
		return
	}
	bin := findCliclick()
	if bin == "" {
		return
	}
	if len(key) == 1 && code != "Space" {
		_ = exec.Command(bin, "t:"+key).Run()
		return
	}
	var kp string
	switch code {
	case "Enter", "NumpadEnter":
		kp = "return"
	case "Tab":
		kp = "tab"
	case "Space":
		kp = "space"
	case "Backspace":
		kp = "delete"
	case "Delete":
		kp = "fwd-delete"
	case "Escape":
		kp = "esc"
	case "ArrowLeft":
		kp = "arrow-left"
	case "ArrowRight":
		kp = "arrow-right"
	case "ArrowDown":
		kp = "arrow-down"
	case "ArrowUp":
		kp = "arrow-up"
	case "Home":
		kp = "home"
	case "End":
		kp = "end"
	case "PageUp":
		kp = "page-up"
	case "PageDown":
		kp = "page-down"
	default:
		return
	}
	_ = exec.Command(bin, "kp:"+kp).Run()
}

func InjectHotkey(keys []string) {
	if len(keys) == 0 {
		return
	}
	bin := findCliclick()
	if bin == "" {
		return
	}
	var mods []string
	var mainKey string
	for _, k := range keys {
		switch strings.ToLower(k) {
		case "cmd", "meta", "win":
			mods = append(mods, "cmd")
		case "ctrl", "control":
			mods = append(mods, "ctrl")
		case "alt", "option":
			mods = append(mods, "alt")
		case "shift":
			mods = append(mods, "shift")
		default:
			mainKey = strings.ToLower(k)
		}
	}
	var args []string
	if len(mods) > 0 {
		args = append(args, "kd:"+strings.Join(mods, ","))
	}
	switch mainKey {
	case "":
	case "enter", "return":
		args = append(args, "kp:return")
	case "tab":
		args = append(args, "kp:tab")
	case "esc", "escape":
		args = append(args, "kp:esc")
	case "backspace":
		args = append(args, "kp:delete")
	case "space":
		args = append(args, "kp:space")
	default:
		if len(mainKey) == 1 {
			args = append(args, "t:"+mainKey)
		}
	}
	if len(mods) > 0 {
		args = append(args, "ku:"+strings.Join(mods, ","))
	}
	if len(args) > 0 {
		_ = exec.Command(bin, args...).Run()
	}
}

func SetClipboardText(text string) {
	cmd := exec.Command("/usr/bin/pbcopy")
	cmd.Stdin = strings.NewReader(text)
	_ = cmd.Run()
}
