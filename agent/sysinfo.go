package main

import (
	"fmt"
	"net"
	"os"
	"os/exec"
	"runtime"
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
	return 22
}

func HasFFmpeg() bool {
	if _, err := exec.LookPath("ffmpeg"); err == nil {
		return true
	}
	if runtime.GOOS == "darwin" {
		for _, p := range []string{"/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"} {
			if _, err := os.Stat(p); err == nil {
				return true
			}
		}
	}
	return false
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
		LANPort:      GetLANServerPort(),
		SSHPort:      DetectLocalSSHPort(),
		HasVNC:       DetectLocalPortOpen(5900),
		HasRDP:       DetectLocalPortOpen(3389),
		HasDisplay:   len(screens) > 0,
		Screens:      screens,
		HasFFmpeg:    HasFFmpeg(),
		AgentVersion: AgentVersion,
	}
}
