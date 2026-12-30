//go:build windows

package main

import (
	"fmt"
	"math"
	"sync"
	"syscall"
	"unsafe"
)

var (
	dispUser32                     = syscall.NewLazyDLL("user32.dll")
	dispProcEnumDisplayDevicesW    = dispUser32.NewProc("EnumDisplayDevicesW")
	dispProcEnumDisplaySettingsW   = dispUser32.NewProc("EnumDisplaySettingsW")
	dispProcChangeDisplaySettingsE = dispUser32.NewProc("ChangeDisplaySettingsExW")
)

const (
	dispEnumCurrentSettings = 0xFFFFFFFF

	dispDMBitsPerPel       = 0x00040000
	dispDMPelsWidth        = 0x00080000
	dispDMPelsHeight       = 0x00100000
	dispDMDisplayFrequency = 0x00400000

	dispChangeSuccessful = 0
	dispChangeRestart    = 1
	dispChangeFailed     = -1
	dispChangeBadMode    = -2
	dispChangeNotUpdated = -3
	dispChangeBadFlags   = -4
	dispChangeBadParam   = -5
	dispChangeBadDualView = -6

	dispDevAttachedToDesktop = 0x00000001
	dispDevPrimaryDevice     = 0x00000004
)

// winDevModeW matches the exact 220-byte Win32 DEVMODEW structure layout.
type winDevModeW struct {
	dmDeviceName         [32]uint16
	dmSpecVersion        uint16
	dmDriverVersion      uint16
	dmSize               uint16
	dmDriverExtra        uint16
	dmFields             uint32
	dmPositionX          int32
	dmPositionY          int32
	dmDisplayOrientation uint32
	dmDisplayFixedOutput uint32
	dmColor              int16
	dmDuplex             int16
	dmYResolution        int16
	dmTTOption           int16
	dmCollate            int16
	dmFormName           [32]uint16
	dmLogPixels          uint16
	dmBitsPerPel         uint32
	dmPelsWidth          uint32
	dmPelsHeight         uint32
	dmDisplayFlags       uint32
	dmDisplayFrequency   uint32
	dmICMMethod          uint32
	dmICMIntent          uint32
	dmMediaType          uint32
	dmDitherType         uint32
	dmReserved1          uint32
	dmReserved2          uint32
	dmPanningWidth       uint32
	dmPanningHeight      uint32
}

// Compile-time guard verifying DEVMODEW is exactly 220 bytes.
var _ [220]byte = [unsafe.Sizeof(winDevModeW{})]byte{}

// winDisplayDeviceW matches the 840-byte Win32 DISPLAY_DEVICEW structure layout.
type winDisplayDeviceW struct {
	cb           uint32
	deviceName   [32]uint16
	deviceString [128]uint16
	stateFlags   uint32
	deviceID     [128]uint16
	deviceKey    [128]uint16
}

var (
	dispModeMu       sync.Mutex
	savedOrigModes   = make(map[string]winDevModeW) // key "" denotes primary display (nil device ptr)
	savedOrigDevMode *winDevModeW
)

func resolveWinDisplayDeviceName(displayIdx int) string {
	if displayIdx <= 0 {
		return ""
	}
	var attached []string
	var primaryName string
	for devNum := uint32(0); devNum < 64; devNum++ {
		var dd winDisplayDeviceW
		dd.cb = uint32(unsafe.Sizeof(dd))
		r1, _, _ := dispProcEnumDisplayDevicesW.Call(0, uintptr(devNum), uintptr(unsafe.Pointer(&dd)), 0)
		if r1 == 0 {
			break
		}
		if (dd.stateFlags & dispDevAttachedToDesktop) == 0 {
			continue
		}
		name := syscall.UTF16ToString(dd.deviceName[:])
		if (dd.stateFlags & dispDevPrimaryDevice) != 0 {
			primaryName = name
		}
		attached = append(attached, name)
	}
	if displayIdx < len(attached) {
		if attached[displayIdx] == primaryName {
			return ""
		}
		return attached[displayIdx]
	}
	return ""
}

func dispDeviceNamePtr(name string) uintptr {
	if name == "" {
		return 0
	}
	p, err := syscall.UTF16PtrFromString(name)
	if err != nil {
		return 0
	}
	return uintptr(unsafe.Pointer(p))
}

func dispChangeErrName(code int32) string {
	switch code {
	case dispChangeRestart:
		return "DISP_CHANGE_RESTART"
	case dispChangeFailed:
		return "DISP_CHANGE_FAILED"
	case dispChangeBadMode:
		return "DISP_CHANGE_BADMODE"
	case dispChangeNotUpdated:
		return "DISP_CHANGE_NOTUPDATED"
	case dispChangeBadFlags:
		return "DISP_CHANGE_BADFLAGS"
	case dispChangeBadParam:
		return "DISP_CHANGE_BADPARAM"
	case dispChangeBadDualView:
		return "DISP_CHANGE_BADDUALVIEW"
	default:
		return fmt.Sprintf("code=%d", code)
	}
}

// SetPhysicalDisplayMode dynamically switches the physical display resolution without
// persisting to the Windows Registry (no CDS_UPDATEREGISTRY), snapshotting the original
// mode once for guaranteed restore.
func SetPhysicalDisplayMode(displayIdx, width, height int) (actualW, actualH int, err error) {
	if width <= 0 || height <= 0 {
		return 0, 0, fmt.Errorf("invalid target resolution %dx%d", width, height)
	}

	dispModeMu.Lock()
	defer dispModeMu.Unlock()

	devName := resolveWinDisplayDeviceName(displayIdx)
	devPtr := dispDeviceNamePtr(devName)

	// Snapshot original display settings once before the first switch (never overwrite).
	needSave := false
	var origSnapshot winDevModeW
	if _, exists := savedOrigModes[devName]; !exists {
		origSnapshot.dmSize = uint16(unsafe.Sizeof(origSnapshot))
		r1, _, _ := dispProcEnumDisplaySettingsW.Call(devPtr, uintptr(dispEnumCurrentSettings), uintptr(unsafe.Pointer(&origSnapshot)))
		if r1 == 0 {
			return 0, 0, fmt.Errorf("EnumDisplaySettingsW(ENUM_CURRENT_SETTINGS) failed")
		}
		needSave = true
	}

	targetAspect := float64(width) / float64(height)
	var bestExact winDevModeW
	hasExact := false
	var bestApprox winDevModeW
	hasApprox := false
	bestApproxAspectDiff := math.MaxFloat64
	bestApproxDist := math.MaxFloat64

	for modeNum := uint32(0); modeNum < 4096; modeNum++ {
		var dm winDevModeW
		dm.dmSize = uint16(unsafe.Sizeof(dm))
		r1, _, _ := dispProcEnumDisplaySettingsW.Call(devPtr, uintptr(modeNum), uintptr(unsafe.Pointer(&dm)))
		if r1 == 0 {
			break
		}
		if dm.dmPelsWidth == 0 || dm.dmPelsHeight == 0 {
			continue
		}

		w := int(dm.dmPelsWidth)
		h := int(dm.dmPelsHeight)

		if w == width && h == height {
			if !hasExact || isBetterWinMode(dm, bestExact) {
				bestExact = dm
				hasExact = true
			}
			continue
		}

		if hasExact {
			continue
		}

		aspect := float64(w) / float64(h)
		aspectDiff := math.Abs(aspect - targetAspect)
		dist := math.Abs(float64(w-width)) + math.Abs(float64(h-height))

		if !hasApprox {
			bestApprox = dm
			hasApprox = true
			bestApproxAspectDiff = aspectDiff
			bestApproxDist = dist
			continue
		}

		// Prefer matching aspect ratio (within 0.03), then smallest pixel distance, then 32bpp & highest Hz.
		const aspectEps = 0.03
		if aspectDiff+aspectEps < bestApproxAspectDiff {
			bestApprox = dm
			bestApproxAspectDiff = aspectDiff
			bestApproxDist = dist
		} else if math.Abs(aspectDiff-bestApproxAspectDiff) <= aspectEps {
			if dist < bestApproxDist-1 {
				bestApprox = dm
				bestApproxAspectDiff = aspectDiff
				bestApproxDist = dist
			} else if math.Abs(dist-bestApproxDist) <= 1 && isBetterWinMode(dm, bestApprox) {
				bestApprox = dm
				bestApproxAspectDiff = aspectDiff
				bestApproxDist = dist
			}
		}
	}

	var chosen winDevModeW
	if hasExact {
		chosen = bestExact
	} else if hasApprox {
		chosen = bestApprox
	} else {
		return 0, 0, fmt.Errorf("no supported display modes found")
	}

	chosen.dmSize = uint16(unsafe.Sizeof(chosen))
	chosen.dmFields = dispDMPelsWidth | dispDMPelsHeight
	if chosen.dmBitsPerPel > 0 {
		chosen.dmFields |= dispDMBitsPerPel
	}
	if chosen.dmDisplayFrequency > 0 {
		chosen.dmFields |= dispDMDisplayFrequency
	}

	// Dynamic change (dwflags = 0, NOT CDS_UPDATEREGISTRY) so even a hard reboot reverts cleanly.
	ret, _, _ := dispProcChangeDisplaySettingsE.Call(devPtr, uintptr(unsafe.Pointer(&chosen)), 0, 0, 0)
	if int32(ret) != dispChangeSuccessful {
		return 0, 0, fmt.Errorf("ChangeDisplaySettingsExW(%dx%d) failed: %s", chosen.dmPelsWidth, chosen.dmPelsHeight, dispChangeErrName(int32(ret)))
	}

	if needSave {
		savedOrigModes[devName] = origSnapshot
		if devName == "" && savedOrigDevMode == nil {
			cp := origSnapshot
			savedOrigDevMode = &cp
		}
	}

	return int(chosen.dmPelsWidth), int(chosen.dmPelsHeight), nil
}

func isBetterWinMode(cand, cur winDevModeW) bool {
	cand32 := cand.dmBitsPerPel == 32
	cur32 := cur.dmBitsPerPel == 32
	if cand32 != cur32 {
		return cand32
	}
	if cand.dmBitsPerPel != cur.dmBitsPerPel {
		return cand.dmBitsPerPel > cur.dmBitsPerPel
	}
	return cand.dmDisplayFrequency > cur.dmDisplayFrequency
}

// RestorePhysicalDisplayMode restores any previously switched displays to their original
// snapshotted DEVMODEW and clears the saved state. Safe and idempotent if never switched.
func RestorePhysicalDisplayMode() (restored bool, err error) {
	dispModeMu.Lock()
	defer dispModeMu.Unlock()

	if len(savedOrigModes) == 0 {
		return false, nil
	}

	var firstErr error
	anyRestored := false
	for devName, orig := range savedOrigModes {
		dm := orig
		dm.dmSize = uint16(unsafe.Sizeof(dm))
		dm.dmFields = dispDMPelsWidth | dispDMPelsHeight
		if dm.dmBitsPerPel > 0 {
			dm.dmFields |= dispDMBitsPerPel
		}
		if dm.dmDisplayFrequency > 0 {
			dm.dmFields |= dispDMDisplayFrequency
		}
		devPtr := dispDeviceNamePtr(devName)
		ret, _, _ := dispProcChangeDisplaySettingsE.Call(devPtr, uintptr(unsafe.Pointer(&dm)), 0, 0, 0)
		if int32(ret) == dispChangeSuccessful {
			delete(savedOrigModes, devName)
			if devName == "" {
				savedOrigDevMode = nil
			}
			anyRestored = true
		} else if firstErr == nil {
			firstErr = fmt.Errorf("ChangeDisplaySettingsExW restore failed: %s", dispChangeErrName(int32(ret)))
		}
	}

	if len(savedOrigModes) == 0 {
		savedOrigDevMode = nil
	}
	if firstErr != nil {
		return anyRestored, firstErr
	}
	return anyRestored, nil
}
