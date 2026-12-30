//go:build windows

package main

import (
	"sync"
	"syscall"
	"unsafe"
)

var (
	curUser32            = syscall.NewLazyDLL("user32.dll")
	curProcGetCursorInfo = curUser32.NewProc("GetCursorInfo")
	curProcLoadCursorW   = curUser32.NewProc("LoadCursorW")
)

const (
	curFlagShowing = 0x00000001

	idcArrow       = 32512
	idcIBeam       = 32513
	idcWait        = 32514
	idcCross       = 32515
	idcSizeNWSE    = 32642
	idcSizeNESW    = 32643
	idcSizeWE      = 32644
	idcSizeNS      = 32645
	idcSizeAll     = 32646
	idcNo          = 32648
	idcHand        = 32649
	idcAppStarting = 32650
)

type winCursorPoint struct {
	X int32
	Y int32
}

// winCursorInfo matches Win32 CURSORINFO (24 bytes on 64-bit, 20 bytes on 32-bit).
type winCursorInfo struct {
	cbSize      uint32
	flags       uint32
	hCursor     uintptr
	ptScreenPos winCursorPoint
}

var (
	curHandleOnce sync.Once
	curHandleMap  map[uintptr]string
)

func initCursorHandleMap() {
	curHandleOnce.Do(func() {
		entries := []struct {
			id    uintptr
			shape string
		}{
			{idcArrow, "default"},
			{idcIBeam, "text"},
			{idcWait, "wait"},
			{idcCross, "crosshair"},
			{idcSizeNWSE, "nwse-resize"},
			{idcSizeNESW, "nesw-resize"},
			{idcSizeWE, "ew-resize"},
			{idcSizeNS, "ns-resize"},
			{idcSizeAll, "move"},
			{idcNo, "not-allowed"},
			{idcHand, "pointer"},
			{idcAppStarting, "progress"},
		}
		m := make(map[uintptr]string, len(entries))
		for _, e := range entries {
			h, _, _ := curProcLoadCursorW.Call(0, e.id)
			if h != 0 {
				m[h] = e.shape
			}
		}
		curHandleMap = m
	})
}

// GetCurrentCursorShape returns the CSS cursor shape corresponding to the current
// Windows system cursor, or "default" if the cursor is hidden or unrecognized.
func GetCurrentCursorShape() string {
	initCursorHandleMap()

	var ci winCursorInfo
	ci.cbSize = uint32(unsafe.Sizeof(ci))
	r1, _, _ := curProcGetCursorInfo.Call(uintptr(unsafe.Pointer(&ci)))
	if r1 == 0 || (ci.flags&curFlagShowing) == 0 || ci.hCursor == 0 {
		return "default"
	}
	if shape, ok := curHandleMap[ci.hCursor]; ok {
		return shape
	}
	return "default"
}
