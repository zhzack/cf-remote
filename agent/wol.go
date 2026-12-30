package main

import (
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"os/exec"
	"runtime"
	"strings"
	"time"
)

type WoLSendReq struct {
	MAC         string `json:"mac"`
	BroadcastIP string `json:"broadcast_ip,omitempty"`
	Broadcast   string `json:"broadcast,omitempty"`
}

type WoLSendRes struct {
	OK          bool     `json:"ok"`
	MAC         string   `json:"mac,omitempty"`
	SentTargets []string `json:"sent_targets,omitempty"`
	Error       string   `json:"error,omitempty"`
}

type PowerActionReq struct {
	Action string `json:"action"`
}

type PowerActionRes struct {
	OK     bool   `json:"ok"`
	Action string `json:"action,omitempty"`
	Error  string `json:"error,omitempty"`
}

// ParseMAC6 parses a 6-byte Ethernet MAC address separated by ':' or '-' and returns
// the raw 6 bytes along with canonical lowercase colon-delimited notation.
func ParseMAC6(raw string) ([]byte, string, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return nil, "", errors.New("empty MAC address")
	}

	var sep string
	if strings.Contains(s, ":") && !strings.Contains(s, "-") {
		sep = ":"
	} else if strings.Contains(s, "-") && !strings.Contains(s, ":") {
		sep = "-"
	} else {
		return nil, "", fmt.Errorf("invalid MAC address format: %q", raw)
	}

	parts := strings.Split(s, sep)
	if len(parts) != 6 {
		return nil, "", fmt.Errorf("MAC address must have 6 octets: %q", raw)
	}

	mac := make([]byte, 6)
	allZero := true
	for i, p := range parts {
		if len(p) != 2 {
			return nil, "", fmt.Errorf("invalid MAC octet %q in %q", p, raw)
		}
		b, err := hex.DecodeString(p)
		if err != nil || len(b) != 1 {
			return nil, "", fmt.Errorf("invalid hex octet %q in %q", p, raw)
		}
		mac[i] = b[0]
		if b[0] != 0 {
			allZero = false
		}
	}
	if allZero {
		return nil, "", errors.New("all-zero MAC address is not valid for Wake-on-LAN")
	}

	canonical := fmt.Sprintf("%02x:%02x:%02x:%02x:%02x:%02x",
		mac[0], mac[1], mac[2], mac[3], mac[4], mac[5])
	return mac, canonical, nil
}

// BuildMagicPacket constructs a standard 102-byte Wake-on-LAN Magic Packet
// (6 bytes of 0xFF followed by 16 repetitions of the 6-byte target MAC address).
func BuildMagicPacket(macStr string) ([]byte, string, error) {
	mac, canonical, err := ParseMAC6(macStr)
	if err != nil {
		return nil, "", err
	}

	pkt := make([]byte, 102)
	for i := 0; i < 6; i++ {
		pkt[i] = 0xFF
	}
	for i := 0; i < 16; i++ {
		copy(pkt[6+i*6:6+(i+1)*6], mac)
	}
	return pkt, canonical, nil
}

func collectWoLBroadcastTargets(extraBroadcast string) []string {
	seen := make(map[string]bool)
	var targets []string
	add := func(addr string) {
		if addr == "" || seen[addr] {
			return
		}
		seen[addr] = true
		targets = append(targets, addr)
	}

	add("255.255.255.255:9")
	add("255.255.255.255:7")

	if extra := strings.TrimSpace(extraBroadcast); extra != "" {
		if host, port, err := net.SplitHostPort(extra); err == nil {
			if ip := net.ParseIP(host); ip != nil && ip.To4() != nil {
				add(net.JoinHostPort(ip.To4().String(), port))
			}
		} else if ip := net.ParseIP(extra); ip != nil && ip.To4() != nil {
			add(net.JoinHostPort(ip.To4().String(), "9"))
		}
	}

	ifaces, err := net.Interfaces()
	if err != nil {
		return targets
	}
	for _, iface := range ifaces {
		if iface.Flags&net.FlagLoopback != 0 || iface.Flags&net.FlagUp == 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, a := range addrs {
			ipNet, ok := a.(*net.IPNet)
			if !ok {
				continue
			}
			ip4 := ipNet.IP.To4()
			if ip4 == nil || ip4.IsLoopback() || ip4.IsLinkLocalUnicast() {
				continue
			}
			mask := ipNet.Mask
			if len(mask) == net.IPv6len {
				mask = mask[12:]
			}
			if len(mask) != 4 {
				continue
			}
			// Skip /32 host-only masks
			if mask[0] == 0xFF && mask[1] == 0xFF && mask[2] == 0xFF && mask[3] == 0xFF {
				continue
			}
			bcast := net.IPv4(
				ip4[0]|^mask[0],
				ip4[1]|^mask[1],
				ip4[2]|^mask[2],
				ip4[3]|^mask[3],
			)
			add(net.JoinHostPort(bcast.String(), "9"))
		}
	}
	return targets
}

func HandleWoLSend(reqID string, rawPayload json.RawMessage, sendSig func(SignalMessage)) {
	reply := func(res WoLSendRes) {
		sendSig(SignalMessage{
			Type:    "wol_res",
			ReqID:   reqID,
			Payload: mustJSON(res),
		})
	}

	var req WoLSendReq
	if err := json.Unmarshal(rawPayload, &req); err != nil {
		reply(WoLSendRes{OK: false, Error: "invalid wol_send payload: " + err.Error()})
		return
	}

	pkt, canonicalMAC, err := BuildMagicPacket(req.MAC)
	if err != nil {
		reply(WoLSendRes{OK: false, Error: err.Error()})
		return
	}

	bcast := strings.TrimSpace(req.BroadcastIP)
	if bcast == "" {
		bcast = strings.TrimSpace(req.Broadcast)
	}
	targets := collectWoLBroadcastTargets(bcast)
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4zero, Port: 0})
	if err != nil {
		reply(WoLSendRes{OK: false, MAC: canonicalMAC, Error: "udp socket error: " + err.Error()})
		return
	}
	defer conn.Close()

	var sent []string
	var lastErr error
	for _, target := range targets {
		addr, rErr := net.ResolveUDPAddr("udp4", target)
		if rErr != nil {
			lastErr = rErr
			continue
		}
		if _, wErr := conn.WriteToUDP(pkt, addr); wErr != nil {
			lastErr = wErr
			continue
		}
		sent = append(sent, target)
	}

	if len(sent) == 0 {
		errMsg := "failed to send magic packet to any broadcast target"
		if lastErr != nil {
			errMsg = lastErr.Error()
		}
		reply(WoLSendRes{OK: false, MAC: canonicalMAC, Error: errMsg})
		return
	}

	log.Printf("[WoL] Sent magic packet for %s to %v", canonicalMAC, sent)
	reply(WoLSendRes{
		OK:          true,
		MAC:         canonicalMAC,
		SentTargets: sent,
	})
}

func buildPowerCommand(goos, action string) (string, []string, error) {
	switch action {
	case "lock", "sleep", "reboot", "shutdown":
	default:
		return "", nil, fmt.Errorf("unsupported power action: %q", action)
	}

	switch goos {
	case "windows":
		switch action {
		case "lock":
			return "rundll32.exe", []string{"user32.dll,LockWorkStation"}, nil
		case "sleep":
			return "rundll32.exe", []string{"powrprof.dll,SetSuspendState", "0,1,0"}, nil
		case "reboot":
			return "shutdown", []string{"/r", "/t", "2"}, nil
		case "shutdown":
			return "shutdown", []string{"/s", "/t", "2"}, nil
		}
	case "darwin":
		switch action {
		case "lock":
			return "pmset", []string{"displaysleepnow"}, nil
		case "sleep":
			return "pmset", []string{"sleepnow"}, nil
		case "reboot":
			return "osascript", []string{"-e", `tell app "System Events" to restart`}, nil
		case "shutdown":
			return "osascript", []string{"-e", `tell app "System Events" to shut down`}, nil
		}
	case "linux":
		switch action {
		case "lock":
			return "loginctl", []string{"lock-sessions"}, nil
		case "sleep":
			return "systemctl", []string{"suspend"}, nil
		case "reboot":
			return "systemctl", []string{"reboot"}, nil
		case "shutdown":
			return "systemctl", []string{"poweroff"}, nil
		}
	}
	return "", nil, fmt.Errorf("power action %q is not supported on %s", action, goos)
}

func HandlePowerAction(reqID string, rawPayload json.RawMessage, sendSig func(SignalMessage)) {
	reply := func(res PowerActionRes) {
		sendSig(SignalMessage{
			Type:    "power_res",
			ReqID:   reqID,
			Payload: mustJSON(res),
		})
	}

	var req PowerActionReq
	if err := json.Unmarshal(rawPayload, &req); err != nil {
		reply(PowerActionRes{OK: false, Error: "invalid power_action payload: " + err.Error()})
		return
	}

	action := strings.ToLower(strings.TrimSpace(req.Action))
	bin, args, err := buildPowerCommand(runtime.GOOS, action)
	if err != nil {
		reply(PowerActionRes{OK: false, Action: action, Error: err.Error()})
		return
	}

	log.Printf("[Power] Executing power action=%s (%s %v)", action, bin, args)

	if action == "lock" {
		cmd := exec.Command(bin, args...)
		setHiddenProcAttr(cmd)
		if runErr := cmd.Run(); runErr != nil {
			reply(PowerActionRes{OK: false, Action: action, Error: runErr.Error()})
			return
		}
		reply(PowerActionRes{OK: true, Action: action})
		return
	}

	// Reply BEFORE executing sleep/reboot/shutdown so the response reaches the relay cleanly.
	reply(PowerActionRes{OK: true, Action: action})
	go func(b string, a []string, act string) {
		time.Sleep(800 * time.Millisecond)
		cmd := exec.Command(b, a...)
		setHiddenProcAttr(cmd)
		if runErr := cmd.Run(); runErr != nil {
			log.Printf("[Power] Action %s command failed: %v", act, runErr)
		}
	}(bin, args, action)
}
