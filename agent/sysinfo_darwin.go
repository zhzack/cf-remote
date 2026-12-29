//go:build darwin

package main

import (
	"context"
	"os/exec"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

var (
	darwinStaticOnce  sync.Once
	darwinCPUModel    string
	darwinMemTotalMB  int
	darwinStaticGPUs  []GPUInfo
	reDarwinBootSec   = regexp.MustCompile(`sec\s*=\s*(\d+)`)
	reDarwinPageSize  = regexp.MustCompile(`page size of (\d+) bytes`)
	reDarwinVRAM      = regexp.MustCompile(`(\d+)\s*(GB|MB)`)
)

func runDarwinCmd(timeout time.Duration, name string, args ...string) string {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, name, args...).Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

func initDarwinStaticHardware() {
	darwinStaticOnce.Do(func() {
		darwinCPUModel = runDarwinCmd(1500*time.Millisecond, "sysctl", "-n", "machdep.cpu.brand_string")
		if darwinCPUModel == "" {
			darwinCPUModel = runDarwinCmd(1500*time.Millisecond, "sysctl", "-n", "hw.model")
		}

		if memStr := runDarwinCmd(1500*time.Millisecond, "sysctl", "-n", "hw.memsize"); memStr != "" {
			if memBytes, err := strconv.ParseUint(memStr, 10, 64); err == nil {
				darwinMemTotalMB = int(memBytes / (1024 * 1024))
			}
		}

		if sp := runDarwinCmd(2*time.Second, "system_profiler", "SPDisplaysDataType"); sp != "" {
			var cur *GPUInfo
			for _, rawLine := range strings.Split(sp, "\n") {
				line := strings.TrimSpace(rawLine)
				if strings.HasPrefix(line, "Chipset Model:") {
					if cur != nil && cur.Name != "" {
						darwinStaticGPUs = append(darwinStaticGPUs, *cur)
					}
					cur = &GPUInfo{Name: strings.TrimSpace(strings.TrimPrefix(line, "Chipset Model:"))}
				} else if cur != nil && strings.HasPrefix(line, "VRAM") {
					if m := reDarwinVRAM.FindStringSubmatch(line); len(m) == 3 {
						if val, err := strconv.Atoi(m[1]); err == nil {
							if m[2] == "GB" {
								cur.VRAMMB = val * 1024
							} else {
								cur.VRAMMB = val
							}
						}
					}
				}
			}
			if cur != nil && cur.Name != "" {
				darwinStaticGPUs = append(darwinStaticGPUs, *cur)
			}
		}
	})
}

func sampleDarwinCPUUsage() float64 {
	// Sum per-process %CPU divided by logical CPU count (fast, ~20ms)
	if out := runDarwinCmd(1500*time.Millisecond, "ps", "-A", "-o", "%cpu"); out != "" {
		var sum float64
		for _, line := range strings.Split(out, "\n") {
			s := strings.TrimSpace(line)
			if v, err := strconv.ParseFloat(s, 64); err == nil {
				sum += v
			}
		}
		if cores := runtime.NumCPU(); cores > 0 {
			return sum / float64(cores)
		}
	}
	return 0
}

func sampleDarwinMemUsedMB(totalMB int) int {
	out := runDarwinCmd(1500*time.Millisecond, "vm_stat")
	if out == "" {
		return 0
	}
	var pageSize uint64 = 4096
	if m := reDarwinPageSize.FindStringSubmatch(out); len(m) == 2 {
		if ps, err := strconv.ParseUint(m[1], 10, 64); err == nil && ps > 0 {
			pageSize = ps
		}
	}
	var active, wired, compressed uint64
	for _, line := range strings.Split(out, "\n") {
		parts := strings.SplitN(line, ":", 2)
		if len(parts) != 2 {
			continue
		}
		k := strings.TrimSpace(parts[0])
		vStr := strings.TrimSuffix(strings.TrimSpace(parts[1]), ".")
		v, err := strconv.ParseUint(vStr, 10, 64)
		if err != nil {
			continue
		}
		switch k {
		case "Pages active":
			active = v
		case "Pages wired down":
			wired = v
		case "Pages occupied by compressor":
			compressed = v
		}
	}
	usedMB := int(((active + wired + compressed) * pageSize) / (1024 * 1024))
	if totalMB > 0 && usedMB > totalMB {
		usedMB = totalMB
	}
	return usedMB
}

func collectPlatformHardware() *HardwareInfo {
	initDarwinStaticHardware()

	hw := &HardwareInfo{
		CPUModel:    darwinCPUModel,
		CPUCores:    runtime.NumCPU(),
		CPUUsagePct: sampleDarwinCPUUsage(),
		MemTotalMB:  darwinMemTotalMB,
		MemUsedMB:   sampleDarwinMemUsedMB(darwinMemTotalMB),
	}

	// Disk usage via df -k /
	if out := runDarwinCmd(1500*time.Millisecond, "df", "-k", "/"); out != "" {
		lines := strings.Split(out, "\n")
		if len(lines) >= 2 {
			fields := strings.Fields(lines[1])
			if len(fields) >= 4 {
				if totalK, err := strconv.ParseUint(fields[1], 10, 64); err == nil {
					hw.DiskTotalGB = int(totalK / (1024 * 1024))
				}
				if usedK, err := strconv.ParseUint(fields[2], 10, 64); err == nil {
					hw.DiskUsedGB = int(usedK / (1024 * 1024))
				}
			}
		}
	}

	// Uptime via sysctl -n kern.boottime
	if out := runDarwinCmd(1500*time.Millisecond, "sysctl", "-n", "kern.boottime"); out != "" {
		if m := reDarwinBootSec.FindStringSubmatch(out); len(m) == 2 {
			if bootSec, err := strconv.ParseInt(m[1], 10, 64); err == nil && bootSec > 0 {
				if diff := time.Now().Unix() - bootSec; diff > 0 {
					hw.UptimeSec = diff
				}
			}
		}
	}

	if len(darwinStaticGPUs) > 0 {
		hw.GPUs = append([]GPUInfo(nil), darwinStaticGPUs...)
	}

	return hw
}
