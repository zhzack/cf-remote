//go:build linux

package main

import (
	"context"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

var (
	linuxStaticOnce sync.Once
	linuxCPUModel   string
	linuxStaticGPUs []GPUInfo

	linuxCPUMu     sync.Mutex
	linuxPrevCPUOK bool
	linuxPrevIdle  uint64
	linuxPrevTotal uint64
)

func initLinuxStaticHardware() {
	linuxStaticOnce.Do(func() {
		if b, err := os.ReadFile("/proc/cpuinfo"); err == nil {
			var fallback string
			for _, line := range strings.Split(string(b), "\n") {
				parts := strings.SplitN(line, ":", 2)
				if len(parts) != 2 {
					continue
				}
				k := strings.TrimSpace(parts[0])
				v := strings.TrimSpace(parts[1])
				if v == "" {
					continue
				}
				if k == "model name" {
					linuxCPUModel = v
					break
				}
				if (k == "Model" || k == "Hardware") && fallback == "" {
					fallback = v
				}
			}
			if linuxCPUModel == "" {
				linuxCPUModel = fallback
			}
		}

		// Static GPU fallback via lspci (cached once)
		if lspciBin, err := exec.LookPath("lspci"); err == nil {
			ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
			cmd := exec.CommandContext(ctx, lspciBin)
			if out, err := cmd.Output(); err == nil {
				for _, line := range strings.Split(string(out), "\n") {
					low := strings.ToLower(line)
					if !strings.Contains(low, "vga compatible controller") && !strings.Contains(low, "3d controller") && !strings.Contains(low, "display controller") {
						continue
					}
					if idx := strings.Index(line, ": "); idx >= 0 {
						name := strings.TrimSpace(line[idx+2:])
						if name != "" {
							linuxStaticGPUs = append(linuxStaticGPUs, GPUInfo{Name: name})
						}
					}
				}
			}
			cancel()
		}
	})
}

func readLinuxProcStat() (idle, total uint64, ok bool) {
	b, err := os.ReadFile("/proc/stat")
	if err != nil {
		return 0, 0, false
	}
	firstLine, _, _ := strings.Cut(string(b), "\n")
	fields := strings.Fields(firstLine)
	if len(fields) < 5 || fields[0] != "cpu" {
		return 0, 0, false
	}
	var vals []uint64
	for _, f := range fields[1:] {
		v, err := strconv.ParseUint(f, 10, 64)
		if err != nil {
			return 0, 0, false
		}
		vals = append(vals, v)
		total += v
	}
	idle = vals[3]
	if len(vals) > 4 {
		idle += vals[4] // iowait
	}
	return idle, total, true
}

func sampleLinuxCPUUsage() float64 {
	linuxCPUMu.Lock()
	defer linuxCPUMu.Unlock()

	if !linuxPrevCPUOK {
		i1, t1, ok1 := readLinuxProcStat()
		if ok1 {
			time.Sleep(120 * time.Millisecond)
			i2, t2, ok2 := readLinuxProcStat()
			if ok2 && t2 > t1 {
				linuxPrevIdle, linuxPrevTotal, linuxPrevCPUOK = i2, t2, true
				idleDelta := i2 - i1
				totalDelta := t2 - t1
				if totalDelta >= idleDelta {
					return float64(totalDelta-idleDelta) * 100.0 / float64(totalDelta)
				}
			}
		}
		// Fallback to /proc/loadavg
		if b, err := os.ReadFile("/proc/loadavg"); err == nil {
			fields := strings.Fields(string(b))
			if len(fields) >= 1 {
				if l1, err := strconv.ParseFloat(fields[0], 64); err == nil {
					return (l1 / float64(runtime.NumCPU())) * 100.0
				}
			}
		}
		return 0
	}

	i2, t2, ok := readLinuxProcStat()
	if !ok || t2 <= linuxPrevTotal {
		return 0
	}
	idleDelta := i2 - linuxPrevIdle
	totalDelta := t2 - linuxPrevTotal
	linuxPrevIdle, linuxPrevTotal = i2, t2
	if totalDelta < idleDelta {
		return 0
	}
	return float64(totalDelta-idleDelta) * 100.0 / float64(totalDelta)
}

func collectPlatformHardware() *HardwareInfo {
	initLinuxStaticHardware()

	hw := &HardwareInfo{
		CPUModel:    linuxCPUModel,
		CPUCores:    runtime.NumCPU(),
		CPUUsagePct: sampleLinuxCPUUsage(),
	}

	// Memory from /proc/meminfo
	if b, err := os.ReadFile("/proc/meminfo"); err == nil {
		vals := make(map[string]uint64, 8)
		for _, line := range strings.Split(string(b), "\n") {
			parts := strings.SplitN(line, ":", 2)
			if len(parts) != 2 {
				continue
			}
			key := strings.TrimSpace(parts[0])
			fields := strings.Fields(parts[1])
			if len(fields) == 0 {
				continue
			}
			if kb, err := strconv.ParseUint(fields[0], 10, 64); err == nil {
				vals[key] = kb
			}
		}
		totalKB := vals["MemTotal"]
		availKB, hasAvail := vals["MemAvailable"]
		if !hasAvail {
			availKB = vals["MemFree"] + vals["Buffers"] + vals["Cached"]
		}
		hw.MemTotalMB = int(totalKB / 1024)
		if totalKB >= availKB {
			hw.MemUsedMB = int((totalKB - availKB) / 1024)
		}
	}

	// Uptime from /proc/uptime
	if b, err := os.ReadFile("/proc/uptime"); err == nil {
		fields := strings.Fields(string(b))
		if len(fields) >= 1 {
			if sec, err := strconv.ParseFloat(fields[0], 64); err == nil {
				hw.UptimeSec = int64(sec)
			}
		}
	}

	// Root disk usage via syscall.Statfs
	var st syscall.Statfs_t
	if err := syscall.Statfs("/", &st); err == nil && st.Bsize > 0 {
		bsize := uint64(st.Bsize)
		totalBytes := st.Blocks * bsize
		freeBytes := st.Bfree * bsize
		hw.DiskTotalGB = int(totalBytes / (1024 * 1024 * 1024))
		if totalBytes >= freeBytes {
			hw.DiskUsedGB = int((totalBytes - freeBytes) / (1024 * 1024 * 1024))
		}
	}

	// GPUs: live nvidia-smi preferred, else cached lspci
	nvGPUs := queryNvidiaSMI()
	if len(nvGPUs) > 0 {
		hw.GPUs = nvGPUs
	} else if len(linuxStaticGPUs) > 0 {
		hw.GPUs = append([]GPUInfo(nil), linuxStaticGPUs...)
	}

	return hw
}
