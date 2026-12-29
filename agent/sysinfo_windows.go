//go:build windows

package main

import (
	"context"
	"encoding/binary"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows/registry"
)

var (
	hwKernel32              = syscall.NewLazyDLL("kernel32.dll")
	procGlobalMemoryStatus  = hwKernel32.NewProc("GlobalMemoryStatusEx")
	procGetTickCount64      = hwKernel32.NewProc("GetTickCount64")
	procGetDiskFreeSpaceExW = hwKernel32.NewProc("GetDiskFreeSpaceExW")
	procGetSystemTimes      = hwKernel32.NewProc("GetSystemTimes")
)

type winMemoryStatusEx struct {
	Length               uint32
	MemoryLoad           uint32
	TotalPhys            uint64
	AvailPhys            uint64
	TotalPageFile        uint64
	AvailPageFile        uint64
	TotalVirtual         uint64
	AvailVirtual         uint64
	AvailExtendedVirtual uint64
}

type winFileTime struct {
	LowDateTime  uint32
	HighDateTime uint32
}

func (ft winFileTime) u64() uint64 {
	return uint64(ft.HighDateTime)<<32 | uint64(ft.LowDateTime)
}

var (
	winStaticOnce sync.Once
	winCPUModel   string
	winStaticGPUs []GPUInfo

	winCPUMu      sync.Mutex
	winPrevCPUOK  bool
	winPrevIdle   uint64
	winPrevKernel uint64
	winPrevUser   uint64
)

func isVirtualWindowsGPU(name string) bool {
	low := strings.ToLower(name)
	for _, kw := range []string{
		"virtual", "orayidd", "todesk", "parsec", "sunlogin",
		"microsoft basic display", "indirect display", "iddcx", "spacedesk",
	} {
		if strings.Contains(low, kw) {
			return true
		}
	}
	return false
}

func readRegistryGPUs() []GPUInfo {
	const classPath = `SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}`
	root, err := registry.OpenKey(registry.LOCAL_MACHINE, classPath, registry.ENUMERATE_SUB_KEYS)
	if err != nil {
		return nil
	}
	defer root.Close()

	subkeys, err := root.ReadSubKeyNames(-1)
	if err != nil {
		return nil
	}

	var physical, virtual []GPUInfo
	seen := make(map[string]bool)

	for _, sk := range subkeys {
		if len(sk) != 4 || sk[0] < '0' || sk[0] > '9' {
			continue
		}
		k, err := registry.OpenKey(root, sk, registry.QUERY_VALUE)
		if err != nil {
			continue
		}
		name, _, err := k.GetStringValue("DriverDesc")
		name = strings.TrimSpace(name)
		if err != nil || name == "" {
			_ = k.Close()
			continue
		}

		var vramBytes uint64
		if qw, _, err := k.GetIntegerValue("HardwareInformation.qwMemorySize"); err == nil && qw > 0 {
			vramBytes = qw
		} else if raw, _, err := k.GetBinaryValue("HardwareInformation.MemorySize"); err == nil {
			if len(raw) >= 8 {
				vramBytes = binary.LittleEndian.Uint64(raw[:8])
			} else if len(raw) >= 4 {
				vramBytes = uint64(binary.LittleEndian.Uint32(raw[:4]))
			}
		} else if dw, _, err := k.GetIntegerValue("HardwareInformation.MemorySize"); err == nil && dw > 0 {
			vramBytes = dw
		}
		_ = k.Close()

		if seen[name] {
			continue
		}
		seen[name] = true

		info := GPUInfo{
			Name:   name,
			VRAMMB: int(vramBytes / (1024 * 1024)),
		}
		if isVirtualWindowsGPU(name) {
			virtual = append(virtual, info)
		} else {
			physical = append(physical, info)
		}
	}

	if len(physical) > 0 {
		return physical
	}
	return virtual
}

func initWindowsStaticHardware() {
	winStaticOnce.Do(func() {
		// 1. CPU model from Windows Registry (zero subprocess, < 1ms)
		if k, err := registry.OpenKey(registry.LOCAL_MACHINE, `HARDWARE\DESCRIPTION\System\CentralProcessor\0`, registry.QUERY_VALUE); err == nil {
			if s, _, err := k.GetStringValue("ProcessorNameString"); err == nil {
				winCPUModel = strings.TrimSpace(s)
			}
			_ = k.Close()
		}
		if winCPUModel == "" {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			cmd := exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
				"(Get-CimInstance Win32_Processor | Select-Object -First 1 -ExpandProperty Name)")
			setHiddenProcAttr(cmd)
			if out, err := cmd.Output(); err == nil {
				winCPUModel = strings.TrimSpace(string(out))
			}
			cancel()
		}

		// 2. Static GPU list from Display Class Registry (true 64-bit VRAM, zero subprocess, < 1ms)
		winStaticGPUs = readRegistryGPUs()
		if len(winStaticGPUs) == 0 {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			cmd := exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
				"Get-CimInstance Win32_VideoController | ForEach-Object { ($_.Name) + '|' + ([int64]$_.AdapterRAM) }")
			setHiddenProcAttr(cmd)
			if out, err := cmd.Output(); err == nil {
				for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
					line = strings.TrimSpace(line)
					if line == "" {
						continue
					}
					parts := strings.SplitN(line, "|", 2)
					name := strings.TrimSpace(parts[0])
					if name == "" {
						continue
					}
					var vramMB int
					if len(parts) == 2 {
						if b, err := strconv.ParseInt(strings.TrimSpace(parts[1]), 10, 64); err == nil && b > 0 {
							vramMB = int(b / (1024 * 1024))
						}
					}
					winStaticGPUs = append(winStaticGPUs, GPUInfo{Name: name, VRAMMB: vramMB})
				}
			}
			cancel()
		}
	})
}

func readWinSystemTimes() (idle, kernel, user uint64, ok bool) {
	var ftIdle, ftKernel, ftUser winFileTime
	r1, _, _ := procGetSystemTimes.Call(
		uintptr(unsafe.Pointer(&ftIdle)),
		uintptr(unsafe.Pointer(&ftKernel)),
		uintptr(unsafe.Pointer(&ftUser)),
	)
	if r1 == 0 {
		return 0, 0, 0, false
	}
	return ftIdle.u64(), ftKernel.u64(), ftUser.u64(), true
}

func sampleWinCPUUsage() float64 {
	winCPUMu.Lock()
	defer winCPUMu.Unlock()

	if !winPrevCPUOK {
		i1, k1, u1, ok1 := readWinSystemTimes()
		if !ok1 {
			return 0
		}
		time.Sleep(200 * time.Millisecond)
		i2, k2, u2, ok2 := readWinSystemTimes()
		if !ok2 {
			return 0
		}
		winPrevIdle, winPrevKernel, winPrevUser, winPrevCPUOK = i2, k2, u2, true
		return calcWinCPUPct(i1, k1, u1, i2, k2, u2)
	}

	i2, k2, u2, ok := readWinSystemTimes()
	if !ok {
		return 0
	}
	pct := calcWinCPUPct(winPrevIdle, winPrevKernel, winPrevUser, i2, k2, u2)
	winPrevIdle, winPrevKernel, winPrevUser = i2, k2, u2
	return pct
}

func calcWinCPUPct(i1, k1, u1, i2, k2, u2 uint64) float64 {
	idleDelta := i2 - i1
	kernelDelta := k2 - k1
	userDelta := u2 - u1
	total := kernelDelta + userDelta
	if total == 0 || total < idleDelta {
		return 0
	}
	busy := total - idleDelta
	return float64(busy) * 100.0 / float64(total)
}

func collectPlatformHardware() *HardwareInfo {
	initWindowsStaticHardware()

	hw := &HardwareInfo{
		CPUModel:    winCPUModel,
		CPUCores:    runtime.NumCPU(),
		CPUUsagePct: sampleWinCPUUsage(),
	}

	// Memory via GlobalMemoryStatusEx
	var mem winMemoryStatusEx
	mem.Length = uint32(unsafe.Sizeof(mem))
	if r1, _, _ := procGlobalMemoryStatus.Call(uintptr(unsafe.Pointer(&mem))); r1 != 0 {
		hw.MemTotalMB = int(mem.TotalPhys / (1024 * 1024))
		if mem.TotalPhys >= mem.AvailPhys {
			hw.MemUsedMB = int((mem.TotalPhys - mem.AvailPhys) / (1024 * 1024))
		}
	}

	// Uptime via GetTickCount64
	if r1, _, _ := procGetTickCount64.Call(); r1 != 0 {
		hw.UptimeSec = int64(uint64(r1) / 1000)
	}

	// System drive disk usage via GetDiskFreeSpaceExW
	drive := os.Getenv("SystemDrive")
	if drive == "" {
		drive = "C:"
	}
	if !strings.HasSuffix(drive, `\`) {
		drive += `\`
	}
	if rootPtr, err := syscall.UTF16PtrFromString(drive); err == nil {
		var freeAvail, totalBytes, totalFree uint64
		if r1, _, _ := procGetDiskFreeSpaceExW.Call(
			uintptr(unsafe.Pointer(rootPtr)),
			uintptr(unsafe.Pointer(&freeAvail)),
			uintptr(unsafe.Pointer(&totalBytes)),
			uintptr(unsafe.Pointer(&totalFree)),
		); r1 != 0 && totalBytes > 0 {
			hw.DiskTotalGB = int(totalBytes / (1024 * 1024 * 1024))
			if totalBytes >= totalFree {
				hw.DiskUsedGB = int((totalBytes - totalFree) / (1024 * 1024 * 1024))
			}
		}
	}

	// GPUs: prefer live nvidia-smi metrics merged with cached physical GPUs
	nvGPUs := queryNvidiaSMI()
	if len(nvGPUs) > 0 {
		merged := make([]GPUInfo, 0, len(nvGPUs)+len(winStaticGPUs))
		merged = append(merged, nvGPUs...)
		for _, sg := range winStaticGPUs {
			low := strings.ToLower(sg.Name)
			if strings.Contains(low, "nvidia") {
				continue // already covered with live VRAM & UtilPct
			}
			merged = append(merged, sg)
		}
		hw.GPUs = merged
	} else if len(winStaticGPUs) > 0 {
		hw.GPUs = append([]GPUInfo(nil), winStaticGPUs...)
	}

	return hw
}
