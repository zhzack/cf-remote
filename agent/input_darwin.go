//go:build darwin

package main

import (
	"fmt"
	"os/exec"
	"strings"
)

func resolveMacPoint(displayIdx int, nx, ny float64) (int, int) {
	screens := ListDisplays()
	w, h := 1920, 1080
	if len(screens) > 0 {
		if displayIdx < 0 || displayIdx >= len(screens) {
			displayIdx = 0
		}
		w = screens[displayIdx].Width
		h = screens[displayIdx].Height
	}
	x := int(nx * float64(w))
	y := int(ny * float64(h))
	return x, y
}

func InjectMouseMove(displayIdx int, nx, ny float64) {
	if _, err := exec.LookPath("cliclick"); err == nil {
		x, y := resolveMacPoint(displayIdx, nx, ny)
		_ = exec.Command("cliclick", fmt.Sprintf("m:%d,%d", x, y)).Run()
	}
}

func InjectMouseButton(displayIdx int, btn string, down bool, nx, ny float64) {
	if _, err := exec.LookPath("cliclick"); err == nil {
		x, y := resolveMacPoint(displayIdx, nx, ny)
		switch btn {
		case "right":
			if down {
				_ = exec.Command("cliclick", fmt.Sprintf("rc:%d,%d", x, y)).Run()
			}
		default:
			if down {
				_ = exec.Command("cliclick", fmt.Sprintf("dd:%d,%d", x, y)).Run()
			} else {
				_ = exec.Command("cliclick", fmt.Sprintf("du:%d,%d", x, y)).Run()
			}
		}
	}
}

func InjectMouseWheel(dx, dy int) {
	// Optional: requires cliclick or CGEvent helper on macOS
}

func InjectKey(code, key string, down bool) {
	if !down {
		return
	}
	if len(key) == 1 {
		esc := strings.ReplaceAll(key, `"`, `\"`)
		_ = exec.Command("osascript", "-e", fmt.Sprintf(`tell application "System Events" to keystroke "%s"`, esc)).Run()
		return
	}
	var keyCode int
	switch code {
	case "Enter", "NumpadEnter":
		keyCode = 36
	case "Tab":
		keyCode = 48
	case "Space":
		keyCode = 49
	case "Backspace":
		keyCode = 51
	case "Escape":
		keyCode = 53
	case "ArrowLeft":
		keyCode = 123
	case "ArrowRight":
		keyCode = 124
	case "ArrowDown":
		keyCode = 125
	case "ArrowUp":
		keyCode = 126
	default:
		return
	}
	_ = exec.Command("osascript", "-e", fmt.Sprintf(`tell application "System Events" to key code %d`, keyCode)).Run()
}

func InjectHotkey(keys []string) {
	if len(keys) == 0 {
		return
	}
	var mods []string
	var mainKey string
	for _, k := range keys {
		switch strings.ToLower(k) {
		case "cmd", "meta", "win":
			mods = append(mods, "command down")
		case "ctrl", "control":
			mods = append(mods, "control down")
		case "alt", "option":
			mods = append(mods, "option down")
		case "shift":
			mods = append(mods, "shift down")
		default:
			mainKey = strings.ToLower(k)
		}
	}
	if mainKey != "" {
		script := fmt.Sprintf(`tell application "System Events" to keystroke "%s" using {%s}`, mainKey, strings.Join(mods, ", "))
		_ = exec.Command("osascript", "-e", script).Run()
	}
}

func SetClipboardText(text string) {
	cmd := exec.Command("pbcopy")
	cmd.Stdin = strings.NewReader(text)
	_ = cmd.Run()
}
