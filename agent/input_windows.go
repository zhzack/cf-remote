//go:build windows

package main

import (
	"os/exec"
	"strings"
	"syscall"
	"unsafe"
)

var (
	user32                          = syscall.NewLazyDLL("user32.dll")
	shcore                          = syscall.NewLazyDLL("shcore.dll")
	procSendInput                   = user32.NewProc("SendInput")
	procGetSystemMetrics            = user32.NewProc("GetSystemMetrics")
	procSetProcessDpiAwarenessCtx   = user32.NewProc("SetProcessDpiAwarenessContext")
	procSetProcessDPIAware          = user32.NewProc("SetProcessDPIAware")
	procSetProcessDpiAwareness      = shcore.NewProc("SetProcessDpiAwareness")
)

func init() {
	// Enable Per-Monitor DPI Awareness v2 so GetSystemMetrics(SM_CXVIRTUALSCREEN) matches
	// physical screen capture resolution (e.g. 3840x2160 on 4K @ 150% scaling) 1:1.
	const dpiAwarenessContextPerMonitorAwareV2 = ^uintptr(3) // (DPI_AWARENESS_CONTEXT)-4
	if procSetProcessDpiAwarenessCtx.Find() == nil {
		if r, _, _ := procSetProcessDpiAwarenessCtx.Call(dpiAwarenessContextPerMonitorAwareV2); r != 0 {
			return
		}
	}
	if procSetProcessDpiAwareness.Find() == nil {
		// PROCESS_PER_MONITOR_DPI_AWARE = 2
		if r, _, _ := procSetProcessDpiAwareness.Call(2); r == 0 {
			return
		}
	}
	if procSetProcessDPIAware.Find() == nil {
		_, _, _ = procSetProcessDPIAware.Call()
	}
}

const (
	smXVirtualScreen  = 76
	smYVirtualScreen  = 77
	smCXVirtualScreen = 78
	smCYVirtualScreen = 79

	inputMouse    = 0
	inputKeyboard = 1

	mouseEventfMove        = 0x0001
	mouseEventfLeftDown    = 0x0002
	mouseEventfLeftUp      = 0x0004
	mouseEventfRightDown   = 0x0008
	mouseEventfRightUp     = 0x0010
	mouseEventfMiddleDown  = 0x0020
	mouseEventfMiddleUp    = 0x0040
	mouseEventfWheel       = 0x0800
	mouseEventfHWheel      = 0x01000
	mouseEventfVirtualDesk = 0x4000
	mouseEventfAbsolute    = 0x8000

	keyEventfExtendedKey = 0x0001
	keyEventfKeyUp       = 0x0002
)

type mouseInput struct {
	dx          int32
	dy          int32
	mouseData   uint32
	dwFlags     uint32
	time        uint32
	dwExtraInfo uintptr
}

type keybdInput struct {
	wVk         uint16
	wScan       uint16
	dwFlags     uint32
	time        uint32
	dwExtraInfo uintptr
}

type inputStruct struct {
	itype uint32
	pad   uint32
	mi    mouseInput
	// mouseInput on amd64 is 32 bytes, matching the largest union arm in INPUT (total 40 bytes)
}

type keyInputStruct struct {
	itype uint32
	pad   uint32
	ki    keybdInput
	pad2  [8]byte
}

func getMetric(idx int) int {
	r, _, _ := procGetSystemMetrics.Call(uintptr(idx))
	return int(int32(r))
}

func normalizedToVirtualAbs(displayIdx int, nx, ny float64) (int32, int32) {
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
	if len(screens) <= 1 {
		return int32(nx * 65535.0), int32(ny * 65535.0)
	}
	if displayIdx < 0 || displayIdx >= len(screens) {
		displayIdx = 0
	}
	sc := screens[displayIdx]
	px := float64(sc.X) + nx*float64(sc.Width-1)
	py := float64(sc.Y) + ny*float64(sc.Height-1)

	vx := float64(getMetric(smXVirtualScreen))
	vy := float64(getMetric(smYVirtualScreen))
	vw := float64(getMetric(smCXVirtualScreen))
	vh := float64(getMetric(smCYVirtualScreen))
	if vw <= 1 || vh <= 1 {
		return int32(nx * 65535.0), int32(ny * 65535.0)
	}

	ax := int32(((px - vx) * 65535.0) / (vw - 1.0))
	ay := int32(((py - vy) * 65535.0) / (vh - 1.0))
	return ax, ay
}

func sendMouse(mi mouseInput) {
	in := inputStruct{itype: inputMouse, mi: mi}
	_, _, _ = procSendInput.Call(1, uintptr(unsafe.Pointer(&in)), unsafe.Sizeof(in))
}

func sendKeyVK(vk uint16, down bool) {
	if vk == 0 {
		return
	}
	var flags uint32
	if !down {
		flags |= keyEventfKeyUp
	}
	switch vk {
	case 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2D, 0x2E, 0x5B, 0x5C, 0xA3, 0xA5:
		flags |= keyEventfExtendedKey
	}
	in := keyInputStruct{
		itype: inputKeyboard,
		ki: keybdInput{
			wVk:     vk,
			dwFlags: flags,
		},
	}
	_, _, _ = procSendInput.Call(1, uintptr(unsafe.Pointer(&in)), unsafe.Sizeof(in))
}

func InjectMouseMove(displayIdx int, nx, ny float64) {
	ax, ay := normalizedToVirtualAbs(displayIdx, nx, ny)
	sendMouse(mouseInput{
		dx:      ax,
		dy:      ay,
		dwFlags: mouseEventfMove | mouseEventfAbsolute | mouseEventfVirtualDesk,
	})
}

func InjectMouseButton(displayIdx int, btn string, down bool, nx, ny float64) {
	ax, ay := normalizedToVirtualAbs(displayIdx, nx, ny)
	var btnFlag uint32
	switch btn {
	case "right":
		if down {
			btnFlag = mouseEventfRightDown
		} else {
			btnFlag = mouseEventfRightUp
		}
	case "middle":
		if down {
			btnFlag = mouseEventfMiddleDown
		} else {
			btnFlag = mouseEventfMiddleUp
		}
	default:
		if down {
			btnFlag = mouseEventfLeftDown
		} else {
			btnFlag = mouseEventfLeftUp
		}
	}
	sendMouse(mouseInput{
		dx:      ax,
		dy:      ay,
		dwFlags: mouseEventfMove | mouseEventfAbsolute | mouseEventfVirtualDesk | btnFlag,
	})
}

func InjectMouseWheel(dx, dy int) {
	if dy != 0 {
		sendMouse(mouseInput{
			mouseData: uint32(int32(dy)),
			dwFlags:   mouseEventfWheel,
		})
	}
	if dx != 0 {
		sendMouse(mouseInput{
			mouseData: uint32(int32(dx)),
			dwFlags:   mouseEventfHWheel,
		})
	}
}

func InjectKey(code, key string, down bool) {
	vk := domCodeToVK(code, key)
	if vk != 0 {
		sendKeyVK(vk, down)
	}
}

func InjectHotkey(keys []string) {
	vks := make([]uint16, 0, len(keys))
	for _, k := range keys {
		vk := hotkeyNameToVK(k)
		if vk != 0 {
			vks = append(vks, vk)
		}
	}
	for _, vk := range vks {
		sendKeyVK(vk, true)
	}
	for i := len(vks) - 1; i >= 0; i-- {
		sendKeyVK(vks[i], false)
	}
}

func SetClipboardText(text string) {
	cmd := exec.Command("powershell", "-NoProfile", "-Command", "Set-Clipboard -Value ([Console]::In.ReadToEnd())")
	setHiddenProcAttr(cmd)
	cmd.Stdin = strings.NewReader(text)
	_ = cmd.Run()
}

func hotkeyNameToVK(name string) uint16 {
	switch strings.ToLower(strings.TrimSpace(name)) {
	case "ctrl", "control":
		return 0x11
	case "alt":
		return 0x12
	case "shift":
		return 0x10
	case "win", "meta", "cmd", "super":
		return 0x5B
	case "tab":
		return 0x09
	case "esc", "escape":
		return 0x1B
	case "enter", "return":
		return 0x0D
	case "del", "delete":
		return 0x2E
	case "backspace":
		return 0x08
	case "space":
		return 0x20
	case "c":
		return 0x43
	case "v":
		return 0x56
	case "x":
		return 0x58
	case "a":
		return 0x41
	case "z":
		return 0x5A
	case "l":
		return 0x4C
	case "d":
		return 0x44
	case "r":
		return 0x52
	case "f4":
		return 0x73
	default:
		return domCodeToVK(name, name)
	}
}

var domCodeVKMap = map[string]uint16{
	"Backspace": 0x08, "Tab": 0x09, "Enter": 0x0D, "NumpadEnter": 0x0D,
	"ShiftLeft": 0xA0, "ShiftRight": 0xA1,
	"ControlLeft": 0xA2, "ControlRight": 0xA3,
	"AltLeft": 0xA4, "AltRight": 0xA5,
	"Pause": 0x13, "CapsLock": 0x14, "Escape": 0x1B, "Space": 0x20,
	"PageUp": 0x21, "PageDown": 0x22, "End": 0x23, "Home": 0x24,
	"ArrowLeft": 0x25, "ArrowUp": 0x26, "ArrowRight": 0x27, "ArrowDown": 0x28,
	"PrintScreen": 0x2C, "Insert": 0x2D, "Delete": 0x2E,
	"MetaLeft": 0x5B, "MetaRight": 0x5C, "ContextMenu": 0x5D,
	"Digit0": 0x30, "Digit1": 0x31, "Digit2": 0x32, "Digit3": 0x33, "Digit4": 0x34,
	"Digit5": 0x35, "Digit6": 0x36, "Digit7": 0x37, "Digit8": 0x38, "Digit9": 0x39,
	"KeyA": 0x41, "KeyB": 0x42, "KeyC": 0x43, "KeyD": 0x44, "KeyE": 0x45, "KeyF": 0x46,
	"KeyG": 0x47, "KeyH": 0x48, "KeyI": 0x49, "KeyJ": 0x4A, "KeyK": 0x4B, "KeyL": 0x4C,
	"KeyM": 0x4D, "KeyN": 0x4E, "KeyO": 0x4F, "KeyP": 0x50, "KeyQ": 0x51, "KeyR": 0x52,
	"KeyS": 0x53, "KeyT": 0x54, "KeyU": 0x55, "KeyV": 0x56, "KeyW": 0x57, "KeyX": 0x58,
	"KeyY": 0x59, "KeyZ": 0x5A,
	"Numpad0": 0x60, "Numpad1": 0x61, "Numpad2": 0x62, "Numpad3": 0x63, "Numpad4": 0x64,
	"Numpad5": 0x65, "Numpad6": 0x66, "Numpad7": 0x67, "Numpad8": 0x68, "Numpad9": 0x69,
	"NumpadMultiply": 0x6A, "NumpadAdd": 0x6B, "NumpadSubtract": 0x6D, "NumpadDecimal": 0x6E, "NumpadDivide": 0x6F,
	"F1": 0x70, "F2": 0x71, "F3": 0x72, "F4": 0x73, "F5": 0x74, "F6": 0x75,
	"F7": 0x76, "F8": 0x77, "F9": 0x78, "F10": 0x79, "F11": 0x7A, "F12": 0x7B,
	"NumLock": 0x90, "ScrollLock": 0x91,
	"Semicolon": 0xBA, "Equal": 0xBB, "Comma": 0xBC, "Minus": 0xBD, "Period": 0xBE,
	"Slash": 0xBF, "Backquote": 0xC0, "BracketLeft": 0xDB, "Backslash": 0xDC,
	"BracketRight": 0xDD, "Quote": 0xDE,
}

func domCodeToVK(code, key string) uint16 {
	if vk, ok := domCodeVKMap[code]; ok {
		return vk
	}
	if len(key) == 1 {
		ch := key[0]
		if ch >= 'a' && ch <= 'z' {
			return uint16(ch - 'a' + 'A')
		}
		if (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') {
			return uint16(ch)
		}
	}
	return 0
}
