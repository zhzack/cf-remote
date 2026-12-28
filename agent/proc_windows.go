//go:build windows

package main

import (
	"os/exec"
	"syscall"
	"unsafe"
)

var (
	modKernel32              = syscall.NewLazyDLL("kernel32.dll")
	procGetConsoleWindow     = modKernel32.NewProc("GetConsoleWindow")
	procGetConsoleProcessLst = modKernel32.NewProc("GetConsoleProcessList")
	procFreeConsole          = modKernel32.NewProc("FreeConsole")
	modUser32Win             = syscall.NewLazyDLL("user32.dll")
	procShowWindow           = modUser32Win.NewProc("ShowWindow")
)

func setHiddenProcAttr(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: 0x08000000, // CREATE_NO_WINDOW
	}
}

// HideDetachedConsole hides and detaches the Windows console window if remote-agent.exe
// is the sole process attached to it (i.e., launched via startup/background rather than an interactive terminal).
func HideDetachedConsole() {
	hwnd, _, _ := procGetConsoleWindow.Call()
	if hwnd == 0 {
		return
	}
	var pids [4]uint32
	n, _, _ := procGetConsoleProcessLst.Call(uintptr(unsafe.Pointer(&pids[0])), uintptr(len(pids)))
	if n <= 1 {
		const swHide = 0
		_, _, _ = procShowWindow.Call(hwnd, swHide)
		_, _, _ = procFreeConsole.Call()
	}
}
