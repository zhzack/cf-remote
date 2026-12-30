//go:build windows

package main

import (
	"fmt"
	"runtime"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"
)

var (
	privUser32               = syscall.NewLazyDLL("user32.dll")
	privGdi32                = syscall.NewLazyDLL("gdi32.dll")
	privKernel32             = syscall.NewLazyDLL("kernel32.dll")
	privProcRegisterClassExW = privUser32.NewProc("RegisterClassExW")
	privProcCreateWindowExW  = privUser32.NewProc("CreateWindowExW")
	privProcShowWindow       = privUser32.NewProc("ShowWindow")
	privProcUpdateWindow     = privUser32.NewProc("UpdateWindow")
	privProcSetLayeredAttr   = privUser32.NewProc("SetLayeredWindowAttributes")
	privProcSetDispAffinity  = privUser32.NewProc("SetWindowDisplayAffinity")
	privProcSetWindowPos     = privUser32.NewProc("SetWindowPos")
	privProcDefWindowProcW   = privUser32.NewProc("DefWindowProcW")
	privProcGetMessageW      = privUser32.NewProc("GetMessageW")
	privProcTranslateMessage = privUser32.NewProc("TranslateMessage")
	privProcDispatchMessageW = privUser32.NewProc("DispatchMessageW")
	privProcPostMessageW     = privUser32.NewProc("PostMessageW")
	privProcPostQuitMessage  = privUser32.NewProc("PostQuitMessage")
	privProcDestroyWindow    = privUser32.NewProc("DestroyWindow")
	privProcGetSystemMetrics = privUser32.NewProc("GetSystemMetrics")
	privProcBlockInput       = privUser32.NewProc("BlockInput")
	privProcGetStockObject   = privGdi32.NewProc("GetStockObject")
	privProcGetModuleHandleW = privKernel32.NewProc("GetModuleHandleW")
)

const (
	privClassName = "CFRemotePrivacyCurtain"

	privSMCXScreen        = 0
	privSMCYScreen        = 1
	privSMXVirtualScreen  = 76
	privSMYVirtualScreen  = 77
	privSMCXVirtualScreen = 78
	privSMCYVirtualScreen = 79

	privBlackBrush = 4

	privWSPopup        = 0x80000000
	privWSExTopmost    = 0x00000008
	privWSExTransparent = 0x00000020
	privWSExToolWindow = 0x00000080
	privWSExLayered    = 0x00080000
	privWSExNoActivate = 0x08000000

	privLWAAlpha             = 0x00000002
	privWDAExcludeFromCapture = 0x00000011

	privSWShowNoActivate = 4
	privSWPNoActivate    = 0x0010
	privSWPShowWindow    = 0x0040

	privWMDestroy = 0x0002
	privWMClose   = 0x0010

	privErrClassAlreadyExists = 1410
)

type privWndClassExW struct {
	cbSize        uint32
	style         uint32
	lpfnWndProc   uintptr
	cbClsExtra    int32
	cbWndExtra    int32
	hInstance     uintptr
	hIcon         uintptr
	hCursor       uintptr
	hbrBackground uintptr
	lpszMenuName  *uint16
	lpszClassName *uint16
	hIconSm       uintptr
}

type privPoint struct {
	X int32
	Y int32
}

type privMsg struct {
	hwnd    uintptr
	message uint32
	wParam  uintptr
	lParam  uintptr
	time    uint32
	pt      privPoint
}

var (
	privWndProcOnce sync.Once
	privWndProcCB   uintptr

	privMu     sync.Mutex
	privActive bool
	privMode   string
	privHWND   uintptr
	privDoneCh chan struct{}
)

func getPrivWndProc() uintptr {
	privWndProcOnce.Do(func() {
		privWndProcCB = syscall.NewCallback(func(hwnd uintptr, msg uint32, wParam, lParam uintptr) uintptr {
			switch msg {
			case privWMClose:
				_, _, _ = privProcDestroyWindow.Call(hwnd)
				return 0
			case privWMDestroy:
				_, _, _ = privProcPostQuitMessage.Call(0)
				return 0
			default:
				r, _, _ := privProcDefWindowProcW.Call(hwnd, uintptr(msg), wParam, lParam)
				return r
			}
		})
	})
	return privWndProcCB
}

func privGetMetric(idx int) int32 {
	r, _, _ := privProcGetSystemMetrics.Call(uintptr(idx))
	return int32(r)
}

type privInitResult struct {
	hwnd uintptr
	mode string
	err  error
}

// SetPrivacyMode enables or disables the Windows privacy curtain (physical black screen
// excluded from DXGI capture via WDA_EXCLUDEFROMCAPTURE).
// Note: We intentionally do NOT call Win32 BlockInput(TRUE) on the curtain thread because
// MSDN restricts SendInput injection to the exact thread that invoked BlockInput(TRUE),
// which would otherwise freeze remote mouse/keyboard input from PeerSession's dispatcher.
func SetPrivacyMode(enabled bool) (mode string, err error) {
	if !enabled {
		return disablePrivacyMode()
	}

	privMu.Lock()
	if privActive {
		m := privMode
		privMu.Unlock()
		return m, nil
	}

	readyCh := make(chan privInitResult, 1)
	doneCh := make(chan struct{})
	cancelled := &atomic.Bool{}

	go runPrivacyCurtainThread(readyCh, doneCh, cancelled)

	var res privInitResult
	select {
	case res = <-readyCh:
	case <-time.After(3 * time.Second):
		cancelled.Store(true)
		privMu.Unlock()
		return "", fmt.Errorf("privacy curtain initialization timed out")
	}

	if res.err != nil {
		privMu.Unlock()
		return "", res.err
	}

	privActive = true
	privMode = res.mode
	privHWND = res.hwnd
	privDoneCh = doneCh
	privMu.Unlock()
	return res.mode, nil
}

func disablePrivacyMode() (string, error) {
	privMu.Lock()
	if !privActive {
		privMu.Unlock()
		return "off", nil
	}
	hwnd := privHWND
	doneCh := privDoneCh
	privActive = false
	privMode = ""
	privHWND = 0
	privDoneCh = nil
	privMu.Unlock()

	if hwnd != 0 {
		_, _, _ = privProcPostMessageW.Call(hwnd, privWMClose, 0, 0)
	}
	if doneCh != nil {
		select {
		case <-doneCh:
		case <-time.After(1 * time.Second):
		}
	}
	return "off", nil
}

// CleanupPrivacyMode ensures the privacy curtain is closed cleanly.
// Safe to call multiple times.
func CleanupPrivacyMode() {
	_, _ = SetPrivacyMode(false)
}

func runPrivacyCurtainThread(readyCh chan<- privInitResult, doneCh chan struct{}, cancelled *atomic.Bool) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	defer close(doneCh)

	if cancelled.Load() {
		return
	}

	hInst, _, _ := privProcGetModuleHandleW.Call(0)
	blackBrush, _, _ := privProcGetStockObject.Call(privBlackBrush)
	classNamePtr, err := syscall.UTF16PtrFromString(privClassName)
	if err != nil {
		readyCh <- privInitResult{err: err}
		return
	}

	wc := privWndClassExW{
		cbSize:        uint32(unsafe.Sizeof(privWndClassExW{})),
		lpfnWndProc:   getPrivWndProc(),
		hInstance:     hInst,
		hbrBackground: blackBrush,
		lpszClassName: classNamePtr,
	}
	atom, _, regErr := privProcRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc)))
	if atom == 0 {
		if errno, ok := regErr.(syscall.Errno); !ok || errno != privErrClassAlreadyExists {
			readyCh <- privInitResult{err: fmt.Errorf("RegisterClassExW failed: %v", regErr)}
			return
		}
	}

	vx := privGetMetric(privSMXVirtualScreen)
	vy := privGetMetric(privSMYVirtualScreen)
	vw := privGetMetric(privSMCXVirtualScreen)
	vh := privGetMetric(privSMCYVirtualScreen)
	if vw <= 0 || vh <= 0 {
		vx, vy = 0, 0
		vw = privGetMetric(privSMCXScreen)
		vh = privGetMetric(privSMCYScreen)
	}

	exStyle := uintptr(privWSExTopmost | privWSExToolWindow | privWSExTransparent | privWSExNoActivate | privWSExLayered)
	style := uintptr(privWSPopup)

	hwnd, _, createErr := privProcCreateWindowExW.Call(
		exStyle,
		uintptr(unsafe.Pointer(classNamePtr)),
		0,
		style,
		uintptr(int(vx)),
		uintptr(int(vy)),
		uintptr(int(vw)),
		uintptr(int(vh)),
		0,
		0,
		hInst,
		0,
	)
	if hwnd == 0 {
		readyCh <- privInitResult{err: fmt.Errorf("CreateWindowExW failed: %v", createErr)}
		return
	}

	// If caller timed out before window creation finished, destroy immediately so no curtain ever leaks.
	if cancelled.Load() {
		_, _, _ = privProcDestroyWindow.Call(hwnd)
		return
	}

	_, _, _ = privProcSetLayeredAttr.Call(hwnd, 0, 255, privLWAAlpha)

	affOK, _, affErr := privProcSetDispAffinity.Call(hwnd, privWDAExcludeFromCapture)
	if affOK == 0 {
		_, _, _ = privProcDestroyWindow.Call(hwnd)
		readyCh <- privInitResult{err: fmt.Errorf("SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE) failed (requires Windows 10 2004+): %v", affErr)}
		return
	}

	if cancelled.Load() {
		_, _, _ = privProcDestroyWindow.Call(hwnd)
		return
	}

	const hwndTopmost = ^uintptr(0) // (HWND)-1
	_, _, _ = privProcSetWindowPos.Call(
		hwnd,
		hwndTopmost,
		uintptr(int(vx)),
		uintptr(int(vy)),
		uintptr(int(vw)),
		uintptr(int(vh)),
		privSWPNoActivate|privSWPShowWindow,
	)
	_, _, _ = privProcShowWindow.Call(hwnd, privSWShowNoActivate)
	_, _, _ = privProcUpdateWindow.Call(hwnd)

	readyCh <- privInitResult{hwnd: hwnd, mode: "wda-curtain"}

	var msg privMsg
	for {
		ret, _, _ := privProcGetMessageW.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
		r32 := int32(ret)
		if r32 <= 0 {
			break
		}
		_, _, _ = privProcTranslateMessage.Call(uintptr(unsafe.Pointer(&msg)))
		_, _, _ = privProcDispatchMessageW.Call(uintptr(unsafe.Pointer(&msg)))
	}
}
