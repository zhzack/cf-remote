//go:build darwin

package main

import (
	"fmt"
	"os"
	"os/exec"
	"strings"
	"sync"
)

var (
	macInputMu     sync.Mutex
	macCliclickBin string
	macCliclickSet bool
)

func findCliclick() string {
	macInputMu.Lock()
	defer macInputMu.Unlock()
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

func resolveMacPoint(displayIdx int, nx, ny float64) (int, int) {
	if nx < 0 {
		nx = 0
	} else if nx > 1 {
		nx = 1
	}
	if ny < 0 {
		ny = 0
	} else if ny > 1 {
		ny = 1
	}

	screens := ListDisplays()
	if len(screens) > 0 {
		if displayIdx < 0 || displayIdx >= len(screens) {
			displayIdx = 0
		}
		sc := screens[displayIdx]
		x := sc.X + int(nx*float64(sc.Width))
		y := sc.Y + int(ny*float64(sc.Height))
		return x, y
	}
	return int(nx * 1920.0), int(ny * 1080.0)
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
