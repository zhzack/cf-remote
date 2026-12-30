//go:build linux

package main

import (
	"fmt"
	"os/exec"
	"strings"
)

func resolveLinuxPoint(displayIdx int, nx, ny float64) (int, int) {
	screens := ListDisplays()
	if len(screens) == 0 {
		return int(nx * 1920), int(ny * 1080)
	}
	if displayIdx < 0 || displayIdx >= len(screens) {
		displayIdx = 0
	}
	sc := screens[displayIdx]
	return sc.X + int(nx*float64(sc.Width)), sc.Y + int(ny*float64(sc.Height))
}

func InjectMouseMove(displayIdx int, nx, ny float64) {
	if mutterInjectMouseMove(nx, ny) {
		return
	}
	if _, err := exec.LookPath("xdotool"); err != nil {
		return
	}
	x, y := resolveLinuxPoint(displayIdx, nx, ny)
	_ = exec.Command("xdotool", "mousemove", fmt.Sprintf("%d", x), fmt.Sprintf("%d", y)).Run()
}

func InjectMouseButton(displayIdx int, btn string, down bool, nx, ny float64) {
	if mutterInjectMouseButton(btn, down, nx, ny) {
		return
	}
	if _, err := exec.LookPath("xdotool"); err != nil {
		return
	}
	x, y := resolveLinuxPoint(displayIdx, nx, ny)
	bNum := "1"
	switch btn {
	case "middle":
		bNum = "2"
	case "right":
		bNum = "3"
	}
	action := "mouseup"
	if down {
		action = "mousedown"
	}
	_ = exec.Command("xdotool", "mousemove", fmt.Sprintf("%d", x), fmt.Sprintf("%d", y), action, bNum).Run()
}

func InjectMouseWheel(dx, dy int) {
	if mutterInjectMouseWheel(dx, dy) {
		return
	}
	if _, err := exec.LookPath("xdotool"); err != nil {
		return
	}
	if dy > 0 {
		_ = exec.Command("xdotool", "click", "4").Run()
	} else if dy < 0 {
		_ = exec.Command("xdotool", "click", "5").Run()
	}
}

func InjectKey(code, key string, down bool) {
	if mutterInjectKey(code, key, down) {
		return
	}
	if _, err := exec.LookPath("xdotool"); err != nil {
		return
	}
	ks := domToX11Keysym(code, key)
	if ks == "" {
		return
	}
	action := "keyup"
	if down {
		action = "keydown"
	}
	_ = exec.Command("xdotool", action, ks).Run()
}

func InjectHotkey(keys []string) {
	if mutterInjectHotkey(keys) {
		return
	}
	if _, err := exec.LookPath("xdotool"); err != nil {
		return
	}
	mapped := make([]string, 0, len(keys))
	for _, k := range keys {
		switch strings.ToLower(k) {
		case "ctrl", "control":
			mapped = append(mapped, "ctrl")
		case "alt":
			mapped = append(mapped, "alt")
		case "shift":
			mapped = append(mapped, "shift")
		case "win", "meta", "super":
			mapped = append(mapped, "super")
		case "del", "delete":
			mapped = append(mapped, "Delete")
		case "esc", "escape":
			mapped = append(mapped, "Escape")
		case "tab":
			mapped = append(mapped, "Tab")
		default:
			mapped = append(mapped, k)
		}
	}
	if len(mapped) > 0 {
		_ = exec.Command("xdotool", "key", strings.Join(mapped, "+")).Run()
	}
}

func SetClipboardText(text string) {
	if _, err := exec.LookPath("xclip"); err == nil {
		cmd := exec.Command("xclip", "-selection", "clipboard")
		cmd.Stdin = strings.NewReader(text)
		_ = cmd.Run()
	} else if _, err := exec.LookPath("wl-copy"); err == nil {
		cmd := exec.Command("wl-copy")
		cmd.Stdin = strings.NewReader(text)
		_ = cmd.Run()
	}
}

func domToX11Keysym(code, key string) string {
	switch code {
	case "Enter", "NumpadEnter":
		return "Return"
	case "Backspace":
		return "BackSpace"
	case "Tab":
		return "Tab"
	case "Escape":
		return "Escape"
	case "Space":
		return "space"
	case "Delete":
		return "Delete"
	case "Home":
		return "Home"
	case "End":
		return "End"
	case "PageUp":
		return "Page_Up"
	case "PageDown":
		return "Page_Down"
	case "ArrowLeft":
		return "Left"
	case "ArrowRight":
		return "Right"
	case "ArrowUp":
		return "Up"
	case "ArrowDown":
		return "Down"
	case "ControlLeft", "ControlRight":
		return "Control_L"
	case "AltLeft", "AltRight":
		return "Alt_L"
	case "ShiftLeft", "ShiftRight":
		return "Shift_L"
	case "MetaLeft", "MetaRight":
		return "Super_L"
	}
	if len(key) == 1 {
		return key
	}
	return ""
}
