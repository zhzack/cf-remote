//go:build windows

package main

import (
	"testing"
	"unsafe"
)

func TestWinDevModeSizeAndModePreference(t *testing.T) {
	if got := unsafe.Sizeof(winDevModeW{}); got != 220 {
		t.Fatalf("winDevModeW size = %d, want 220", got)
	}
	if got := unsafe.Sizeof(winDisplayDeviceW{}); got != 840 {
		t.Fatalf("winDisplayDeviceW size = %d, want 840", got)
	}

	defOut := winDevModeW{dmBitsPerPel: 32, dmDisplayFrequency: 160, dmDisplayFixedOutput: 0}
	centerOut := winDevModeW{dmBitsPerPel: 32, dmDisplayFrequency: 160, dmDisplayFixedOutput: 2}
	lowHz := winDevModeW{dmBitsPerPel: 32, dmDisplayFrequency: 60, dmDisplayFixedOutput: 0}

	if !isBetterWinMode(defOut, centerOut) {
		t.Fatalf("expected DMDFO_DEFAULT (0) to beat DMDFO_CENTER (2) at same bpp/Hz")
	}
	if isBetterWinMode(centerOut, defOut) {
		t.Fatalf("expected DMDFO_CENTER (2) NOT to beat DMDFO_DEFAULT (0)")
	}
	if !isBetterWinMode(defOut, lowHz) {
		t.Fatalf("expected 160Hz to beat 60Hz")
	}
}

func TestGetPhysicalDisplayInfoLive(t *testing.T) {
	curW, curH, nativeW, nativeH := GetPhysicalDisplayInfo(0)
	t.Logf("live display 0: current=%dx%d native=%dx%d", curW, curH, nativeW, nativeH)
	if curW <= 0 || curH <= 0 || nativeW <= 0 || nativeH <= 0 {
		t.Fatalf("unexpected zero dimensions: current=%dx%d native=%dx%d", curW, curH, nativeW, nativeH)
	}
}
