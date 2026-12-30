package main

import (
	"context"
	"fmt"
	"math"
	"net"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

func DetectLocalIP() string {
	conn, err := net.Dial("udp", "223.5.5.5:53")
	if err == nil {
		defer conn.Close()
		if addr, ok := conn.LocalAddr().(*net.UDPAddr); ok {
			return addr.IP.String()
		}
	}
	ips := DetectAllLANIPs()
	if len(ips) > 0 {
		return ips[0]
	}
	return "127.0.0.1"
}

func DetectAllLANIPs() []string {
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return nil
	}
	seen := make(map[string]bool)
	out := make([]string, 0, 4)
	for _, a := range addrs {
		ipNet, ok := a.(*net.IPNet)
		if !ok || ipNet.IP.IsLoopback() || ipNet.IP.IsLinkLocalUnicast() {
			continue
		}
		v4 := ipNet.IP.To4()
		if v4 == nil {
			continue
		}
		s := v4.String()
		if !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	return out
}

func isZeroHardwareAddr(hw net.HardwareAddr) bool {
	for _, b := range hw {
		if b != 0 {
			return false
		}
	}
	return true
}

func DetectMACAddresses() []string {
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil
	}
	seen := make(map[string]bool)
	upMACs := make([]string, 0, 4)
	otherMACs := make([]string, 0, 4)
	for _, iface := range ifaces {
		if iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		if len(iface.HardwareAddr) != 6 || isZeroHardwareAddr(iface.HardwareAddr) {
			continue
		}
		mac := strings.ToLower(iface.HardwareAddr.String())
		if seen[mac] {
			continue
		}
		seen[mac] = true
		if iface.Flags&net.FlagUp != 0 {
			upMACs = append(upMACs, mac)
		} else {
			otherMACs = append(otherMACs, mac)
		}
	}
	return append(upMACs, otherMACs...)
}

func DetectLocalPortOpen(port int) bool {
	c, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", port), 250*time.Millisecond)
	if err == nil {
		_ = c.Close()
		return true
	}
	return false
}

func DetectLocalSSHPort() int {
	if DetectLocalPortOpen(22) {
		return 22
	}
	return 0
}

func HasFFmpeg() bool {
	return ResolveFFmpegPath() != ""
}

var (
	nvidiaSMIOnce sync.Once
	nvidiaSMIPath string
)

func resolveNvidiaSMI() string {
	nvidiaSMIOnce.Do(func() {
		if p, err := exec.LookPath("nvidia-smi"); err == nil {
			nvidiaSMIPath = p
			return
		}
		if runtime.GOOS == "windows" {
			cand := `C:\Windows\System32\nvidia-smi.exe`
			if _, err := os.Stat(cand); err == nil {
				nvidiaSMIPath = cand
			}
		}
	})
	return nvidiaSMIPath
}

func queryNvidiaSMI() []GPUInfo {
	bin := resolveNvidiaSMI()
	if bin == "" {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin,
		"--query-gpu=name,memory.total,utilization.gpu",
		"--format=csv,noheader,nounits",
	)
	setHiddenProcAttr(cmd)
	out, err := cmd.Output()
	if err != nil {
		return nil
	}
	var gpus []GPUInfo
	for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		parts := strings.Split(line, ",")
		if len(parts) < 1 {
			continue
		}
		g := GPUInfo{Name: strings.TrimSpace(parts[0])}
		if len(parts) >= 2 {
			if v, err := strconv.ParseFloat(strings.TrimSpace(parts[1]), 64); err == nil && v > 0 {
				g.VRAMMB = int(math.Round(v))
			}
		}
		if len(parts) >= 3 {
			if u, err := strconv.ParseFloat(strings.TrimSpace(parts[2]), 64); err == nil && u >= 0 {
				g.UtilPct = round1(u)
			}
		}
		if g.Name != "" {
			gpus = append(gpus, g)
		}
	}
	return gpus
}

func round1(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	return math.Round(v*10) / 10
}

func clampPct(v float64) float64 {
	if v < 0 {
		return 0
	}
	if v > 100 {
		return 100
	}
	return round1(v)
}

func CollectHardwareInfo() *HardwareInfo {
	hw := collectPlatformHardware()
	if hw == nil {
		hw = &HardwareInfo{}
	}
	if hw.CPUCores <= 0 {
		hw.CPUCores = runtime.NumCPU()
	}
	hw.CPUUsagePct = clampPct(hw.CPUUsagePct)
	if hw.MemTotalMB < 0 {
		hw.MemTotalMB = 0
	}
	if hw.MemUsedMB < 0 {
		hw.MemUsedMB = 0
	}
	if hw.MemTotalMB > 0 && hw.MemUsedMB > hw.MemTotalMB {
		hw.MemUsedMB = hw.MemTotalMB
	}
	if hw.DiskTotalGB < 0 {
		hw.DiskTotalGB = 0
	}
	if hw.DiskUsedGB < 0 {
		hw.DiskUsedGB = 0
	}
	if hw.DiskTotalGB > 0 && hw.DiskUsedGB > hw.DiskTotalGB {
		hw.DiskUsedGB = hw.DiskTotalGB
	}
	if hw.UptimeSec < 0 {
		hw.UptimeSec = 0
	}
	return hw
}

func CollectSysInfo() SysInfo {
	host, _ := os.Hostname()
	screens := ListDisplays()
	return SysInfo{
		Hostname:     host,
		OS:           runtime.GOOS,
		Arch:         runtime.GOARCH,
		CPUCores:     runtime.NumCPU(),
		IPLocal:      DetectLocalIP(),
		LANIPs:       DetectAllLANIPs(),
		MACAddresses: DetectMACAddresses(),
		LANPort:      GetLANServerPort(),
		SSHPort:      DetectLocalSSHPort(),
		HasVNC:       DetectLocalPortOpen(5900),
		HasRDP:       DetectLocalPortOpen(3389),
		HasDisplay:   len(screens) > 0,
		Screens:      screens,
		HasFFmpeg:    HasFFmpeg(),
		AgentVersion: AgentVersion,
		Hardware:     CollectHardwareInfo(),
	}
}
