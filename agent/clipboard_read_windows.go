//go:build windows

package main

import (
	"errors"
	"runtime"
	"syscall"
	"time"
	"unicode/utf16"
	"unsafe"
)

const cfUnicodeText = 13

var (
	clipUser32                     = syscall.NewLazyDLL("user32.dll")
	clipKernel32                   = syscall.NewLazyDLL("kernel32.dll")
	procIsClipboardFormatAvailable = clipUser32.NewProc("IsClipboardFormatAvailable")
	procOpenClipboard              = clipUser32.NewProc("OpenClipboard")
	procCloseClipboard             = clipUser32.NewProc("CloseClipboard")
	procGetClipboardData           = clipUser32.NewProc("GetClipboardData")
	procGlobalLock                 = clipKernel32.NewProc("GlobalLock")
	procGlobalUnlock               = clipKernel32.NewProc("GlobalUnlock")
	procGlobalSize                 = clipKernel32.NewProc("GlobalSize")
	procRtlMoveMemory              = clipKernel32.NewProc("RtlMoveMemory")
)

var errClipboardTooLarge = errors.New("clipboard content exceeds size limit")

// GetClipboardText reads Unicode text directly via Win32 clipboard APIs without spawning subprocesses.
func GetClipboardText() (string, error) {
	avail, _, _ := procIsClipboardFormatAvailable.Call(cfUnicodeText)
	if avail == 0 {
		return "", nil
	}

	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	opened := false
	for i := 0; i < 3; i++ {
		r, _, _ := procOpenClipboard.Call(0)
		if r != 0 {
			opened = true
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if !opened {
		return "", errors.New("OpenClipboard failed")
	}
	defer procCloseClipboard.Call()

	hMem, _, _ := procGetClipboardData.Call(cfUnicodeText)
	if hMem == 0 {
		return "", nil
	}

	sizeBytes, _, _ := procGlobalSize.Call(hMem)
	if sizeBytes < 2 {
		return "", nil
	}
	// Guard against multi-megabyte clipboard buffers before decoding
	const maxRawUTF16Bytes = (maxClipboardSyncBytes * 2) + 256
	if sizeBytes > maxRawUTF16Bytes {
		return "", errClipboardTooLarge
	}

	ptr, _, _ := procGlobalLock.Call(hMem)
	if ptr == 0 {
		return "", errors.New("GlobalLock failed")
	}
	defer procGlobalUnlock.Call(hMem)

	nUnits := int(sizeBytes / 2)
	u16 := make([]uint16, nUnits)
	_, _, _ = procRtlMoveMemory.Call(uintptr(unsafe.Pointer(&u16[0])), ptr, uintptr(nUnits*2))
	end := len(u16)
	for i, v := range u16 {
		if v == 0 {
			end = i
			break
		}
	}
	if end == 0 {
		return "", nil
	}
	return string(utf16.Decode(u16[:end])), nil
}
