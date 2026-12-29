package main

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

type SSHTCPManager struct {
	mu      sync.Mutex
	conns   map[string]net.Conn
	sendSig func(SignalMessage)
}

func NewSSHTCPManager(sendSig func(SignalMessage)) *SSHTCPManager {
	return &SSHTCPManager{
		conns:   make(map[string]net.Conn),
		sendSig: sendSig,
	}
}

func (m *SSHTCPManager) ActiveCount() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.conns)
}

func (m *SSHTCPManager) HandleMessage(msg SignalMessage) {
	switch msg.Type {
	case "ssh_tcp_open":
		var p struct {
			Host string `json:"host"`
			Port int    `json:"port"`
		}
		_ = json.Unmarshal(msg.Payload, &p)
		if p.Port <= 0 || p.Port > 65535 {
			p.Port = 22
		}
		targetHost := strings.TrimSpace(p.Host)
		if targetHost == "" {
			targetHost = "127.0.0.1"
		}
		addr := net.JoinHostPort(targetHost, fmt.Sprintf("%d", p.Port))
		c, err := net.DialTimeout("tcp", addr, 5*time.Second)
		if err != nil {
			log.Printf("[SSH-TCP] Dial local %s failed: %v", addr, err)
			m.sendSig(SignalMessage{Type: "ssh_tcp_close", ReqID: msg.ReqID, Error: err.Error()})
			return
		}
		m.mu.Lock()
		m.conns[msg.ReqID] = c
		m.mu.Unlock()

		go func(reqID string, conn net.Conn) {
			defer func() {
				_ = conn.Close()
				m.mu.Lock()
				delete(m.conns, reqID)
				m.mu.Unlock()
				m.sendSig(SignalMessage{Type: "ssh_tcp_close", ReqID: reqID})
			}()
			buf := make([]byte, 16384)
			for {
				n, err := conn.Read(buf)
				if n > 0 {
					m.sendSig(SignalMessage{
						Type:  "ssh_tcp_data",
						ReqID: reqID,
						Payload: mustJSON(map[string]string{
							"b64": base64.StdEncoding.EncodeToString(buf[:n]),
						}),
					})
				}
				if err != nil {
					return
				}
			}
		}(msg.ReqID, c)

	case "ssh_tcp_data":
		m.mu.Lock()
		c := m.conns[msg.ReqID]
		m.mu.Unlock()
		if c == nil {
			return
		}
		var p struct {
			B64 string `json:"b64"`
		}
		if err := json.Unmarshal(msg.Payload, &p); err == nil && p.B64 != "" {
			if raw, err := base64.StdEncoding.DecodeString(p.B64); err == nil {
				_, _ = c.Write(raw)
			}
		}

	case "ssh_tcp_close":
		m.mu.Lock()
		if c, ok := m.conns[msg.ReqID]; ok {
			delete(m.conns, msg.ReqID)
			_ = c.Close()
		}
		m.mu.Unlock()
	}
}

func (m *SSHTCPManager) CloseAll() {
	m.mu.Lock()
	for id, c := range m.conns {
		_ = c.Close()
		delete(m.conns, id)
	}
	m.mu.Unlock()
}

// RunSSHProxy implements `remote-agent ssh-proxy <host> [port]` for OpenSSH ProxyCommand.
// It tries a 180ms verified LAN direct connection first (for gigabit speed & <1ms latency),
// and seamlessly falls back to the cloud WSS tunnel when remote.
func RunSSHProxy(controlURL, host string, port int, ssoToken, configPath string) error {
	if controlURL == "" {
		if cfg, err := loadConfig(configPath); err == nil && cfg.ControlURL != "" {
			controlURL = cfg.ControlURL
		} else {
			controlURL = "https://remote.b1uegrey.xyz"
		}
	}
	controlURL = strings.TrimRight(controlURL, "/")

	// Build request to resolve-ssh
	u := fmt.Sprintf("%s/api/devices/resolve-ssh?host=%s&port=%d", controlURL, url.QueryEscape(host), port)
	req, err := http.NewRequest("GET", u, nil)
	if err != nil {
		return err
	}
	if ssoToken == "" {
		ssoToken = os.Getenv("CF_REMOTE_TOKEN")
	}
	if ssoToken != "" {
		req.Header.Set("Authorization", "Bearer "+ssoToken)
	} else if cfg, err := loadConfig(configPath); err == nil && cfg.DeviceID != "" {
		req.Header.Set("X-Device-Id", cfg.DeviceID)
		req.Header.Set("X-Device-Secret", cfg.DeviceSecret)
	}

	httpClient := &http.Client{Timeout: 10 * time.Second}
	resp, err := httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("resolve-ssh request failed: %w", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != 200 {
		return fmt.Errorf("resolve-ssh failed (%d): %s", resp.StatusCode, string(body))
	}

	var resolved struct {
		DeviceID    string          `json:"device_id"`
		LANIPs      []string        `json:"lan_ips"`
		LANPort     int             `json:"lan_port"`
		SSHPort     int             `json:"ssh_port"`
		WSURL       string          `json:"ws_url"`
		DirectWSURL string          `json:"direct_ws_url"`
		Token       string          `json:"token"`
		P2PToken    string          `json:"p2p_token"`
		P2PWSBase   string          `json:"p2p_ws_base"`
		P2PDirectWS string          `json:"p2p_direct_ws"`
		ICEServers  []ICEServerJSON `json:"ice_servers"`
	}
	if err := json.Unmarshal(body, &resolved); err != nil {
		return err
	}
	targetPort := port
	if targetPort <= 0 {
		targetPort = resolved.SSHPort
	}
	if targetPort <= 0 {
		targetPort = 22
	}

	// 1. Try 200ms verified LAN direct connection first!
	if lanIP := probeVerifiedLAN(resolved.DeviceID, resolved.LANIPs, resolved.LANPort); lanIP != "" {
		addr := net.JoinHostPort(lanIP, fmt.Sprintf("%d", targetPort))
		if tcpConn, err := net.DialTimeout("tcp", addr, 500*time.Millisecond); err == nil {
			fmt.Fprintf(os.Stderr, "[cf-remote] LAN direct SSH -> %s\n", addr)
			defer tcpConn.Close()
			done := make(chan struct{}, 2)
			go func() {
				_, _ = io.Copy(tcpConn, os.Stdin)
				done <- struct{}{}
			}()
			go func() {
				_, _ = io.Copy(os.Stdout, tcpConn)
				done <- struct{}{}
			}()
			<-done
			return nil
		}
	}

	// 2. Try Direct Domestic ECS (~20ms, zero cloudflared detour!), then Cloud WSS fallback
	wsConn, routeLabel, err := dialSSHTCPBest(resolved.DirectWSURL, resolved.WSURL, resolved.Token, targetPort)
	if err != nil {
		return fmt.Errorf("wss ssh dial failed: %w", err)
	}
	fmt.Fprintf(os.Stderr, "[cf-remote] %s SSH tunnel -> %s\n", routeLabel, host)
	defer wsConn.Close()

	done := make(chan struct{}, 2)
	go func() {
		buf := make([]byte, 16384)
		for {
			n, err := os.Stdin.Read(buf)
			if n > 0 {
				if wErr := wsConn.WriteMessage(websocket.BinaryMessage, buf[:n]); wErr != nil {
					break
				}
			}
			if err != nil {
				break
			}
		}
		done <- struct{}{}
	}()
	go func() {
		for {
			mt, data, err := wsConn.ReadMessage()
			if err != nil {
				break
			}
			if mt == websocket.BinaryMessage || mt == websocket.TextMessage {
				if _, wErr := os.Stdout.Write(data); wErr != nil {
					break
				}
			}
		}
		done <- struct{}{}
	}()
	<-done
	return nil
}

// RunTCPProxy implements `remote-agent tcp-proxy <host> <remote_port> [-L local_port]`
// allowing native OS remote tools (Windows RDP mstsc 3389, macOS Screen Sharing VNC 5900, Linux RDP/VNC)
// to connect over verified LAN direct (gigabit!) or Cloud WSS tunnel seamlessly.
func RunTCPProxy(controlURL, host string, remotePort, localPort int, ssoToken, configPath string) error {
	if remotePort <= 0 || remotePort > 65535 {
		return fmt.Errorf("invalid remote port: %d", remotePort)
	}
	if localPort <= 0 || localPort > 65535 {
		localPort = remotePort
		if localPort == 3389 {
			localPort = 13389
		} else if localPort == 5900 {
			localPort = 15900
		}
	}

	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", localPort))
	if err != nil {
		return fmt.Errorf("listen 127.0.0.1:%d failed: %w", localPort, err)
	}
	defer ln.Close()
	fmt.Printf("[cf-remote tcp-proxy] Listening on 127.0.0.1:%d -> %s:%d (LAN-direct preferred, cloud WSS fallback)\n",
		localPort, host, remotePort)

	for {
		clientConn, err := ln.Accept()
		if err != nil {
			return err
		}
		go func(c net.Conn) {
			defer c.Close()
			if err := bridgeSingleTCPConn(c, controlURL, host, remotePort, ssoToken, configPath); err != nil {
				log.Printf("[tcp-proxy] bridge error: %v", err)
			}
		}(clientConn)
	}
}

func bridgeSingleTCPConn(clientConn net.Conn, controlURL, host string, remotePort int, ssoToken, configPath string) error {
	if controlURL == "" {
		if cfg, err := loadConfig(configPath); err == nil && cfg.ControlURL != "" {
			controlURL = cfg.ControlURL
		} else {
			controlURL = "https://remote.b1uegrey.xyz"
		}
	}
	controlURL = strings.TrimRight(controlURL, "/")

	u := fmt.Sprintf("%s/api/devices/resolve-ssh?host=%s&port=%d", controlURL, url.QueryEscape(host), remotePort)
	req, err := http.NewRequest("GET", u, nil)
	if err != nil {
		return err
	}
	if ssoToken == "" {
		ssoToken = os.Getenv("CF_REMOTE_TOKEN")
	}
	if ssoToken != "" {
		req.Header.Set("Authorization", "Bearer "+ssoToken)
	} else if cfg, err := loadConfig(configPath); err == nil && cfg.DeviceID != "" {
		req.Header.Set("X-Device-Id", cfg.DeviceID)
		req.Header.Set("X-Device-Secret", cfg.DeviceSecret)
	}

	httpClient := &http.Client{Timeout: 10 * time.Second}
	resp, err := httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != 200 {
		return fmt.Errorf("resolve failed (%d): %s", resp.StatusCode, string(body))
	}

	var resolved struct {
		DeviceID    string          `json:"device_id"`
		LANIPs      []string        `json:"lan_ips"`
		LANPort     int             `json:"lan_port"`
		WSURL       string          `json:"ws_url"`
		DirectWSURL string          `json:"direct_ws_url"`
		Token       string          `json:"token"`
		P2PToken    string          `json:"p2p_token"`
		P2PWSBase   string          `json:"p2p_ws_base"`
		P2PDirectWS string          `json:"p2p_direct_ws"`
		ICEServers  []ICEServerJSON `json:"ice_servers"`
	}
	if err := json.Unmarshal(body, &resolved); err != nil {
		return err
	}

	// Tier 1: 200ms verified LAN direct TCP (1ms, gigabit)
	if lanIP := probeVerifiedLAN(resolved.DeviceID, resolved.LANIPs, resolved.LANPort); lanIP != "" {
		addr := net.JoinHostPort(lanIP, fmt.Sprintf("%d", remotePort))
		if tcpConn, err := net.DialTimeout("tcp", addr, 500*time.Millisecond); err == nil {
			log.Printf("[tcp-proxy] Tier-1 LAN direct -> %s", addr)
			defer tcpConn.Close()
			done := make(chan struct{}, 2)
			go func() {
				_, _ = io.Copy(tcpConn, clientConn)
				done <- struct{}{}
			}()
			go func() {
				_, _ = io.Copy(clientConn, tcpConn)
				done <- struct{}{}
			}()
			<-done
			return nil
		}
	}

	// Tier 2: WebRTC P2P XTCP Direct UDP/SCTP hole-punching (~10ms, bypasses ECS bandwidth completely!)
	if resolved.P2PToken != "" {
		if err := BridgeConnOverP2PXTCP(
			clientConn,
			resolved.P2PDirectWS,
			resolved.P2PWSBase,
			resolved.P2PToken,
			resolved.ICEServers,
			"127.0.0.1",
			remotePort,
		); err == nil {
			return nil
		} else {
			log.Printf("[tcp-proxy] Tier-2 P2P XTCP fallback (%v), using Tier-3 direct domestic ECS", err)
		}
	}

	// Tier 3 (20ms direct domestic ECS) -> Tier 4 (cloudflared WSS fallback)
	wsConn, routeLabel, err := dialSSHTCPBest(resolved.DirectWSURL, resolved.WSURL, resolved.Token, remotePort)
	if err != nil {
		return err
	}
	log.Printf("[tcp-proxy] %s -> %s:%d", routeLabel, host, remotePort)
	defer wsConn.Close()

	done := make(chan struct{}, 2)
	go func() {
		buf := make([]byte, 32768)
		for {
			n, err := clientConn.Read(buf)
			if n > 0 {
				if wErr := wsConn.WriteMessage(websocket.BinaryMessage, buf[:n]); wErr != nil {
					break
				}
			}
			if err != nil {
				break
			}
		}
		done <- struct{}{}
	}()
	go func() {
		for {
			mt, data, err := wsConn.ReadMessage()
			if err != nil {
				break
			}
			if mt == websocket.BinaryMessage || mt == websocket.TextMessage {
				if _, wErr := clientConn.Write(data); wErr != nil {
					break
				}
			}
		}
		done <- struct{}{}
	}()
	<-done
	return nil
}

func probeVerifiedLAN(expectedDeviceID string, ips []string, lanPort int) string {
	if expectedDeviceID == "" || len(ips) == 0 || lanPort <= 0 {
		return ""
	}
	resCh := make(chan string, len(ips))
	client := &http.Client{
		Timeout:   200 * time.Millisecond,
		Transport: &http.Transport{Proxy: nil}, // Direct LAN only, bypass HTTP_PROXY/Clash
	}
	for _, ip := range ips {
		go func(targetIP string) {
			u := fmt.Sprintf("http://%s:%d/_rc_lan_ping", targetIP, lanPort)
			resp, err := client.Get(u)
			if err != nil {
				resCh <- ""
				return
			}
			defer resp.Body.Close()
			var info struct {
				OK       bool   `json:"ok"`
				DeviceID string `json:"device_id"`
			}
			if json.NewDecoder(resp.Body).Decode(&info) == nil && info.OK && info.DeviceID == expectedDeviceID {
				resCh <- targetIP
				return
			}
			resCh <- ""
		}(ip)
	}

	deadline := time.After(240 * time.Millisecond)
	for i := 0; i < len(ips); i++ {
		select {
		case hit := <-resCh:
			if hit != "" {
				return hit
			}
		case <-deadline:
			return ""
		}
	}
	return ""
}

func dialSSHTCPBest(directWSURL, fallbackWSURL, token string, targetPort int) (*websocket.Conn, string, error) {
	type cand struct {
		raw    string
		label  string
		direct bool
	}
	var cands []cand
	if strings.TrimSpace(directWSURL) != "" {
		cands = append(cands, cand{directWSURL, "Tier-3 Direct Domestic ECS (20ms)", true})
	}
	if strings.TrimSpace(fallbackWSURL) != "" && fallbackWSURL != directWSURL {
		cands = append(cands, cand{fallbackWSURL, "Tier-4 Cloud WSS", false})
	}
	var lastErr error
	for _, c := range cands {
		u, err := url.Parse(c.raw)
		if err != nil {
			lastErr = err
			continue
		}
		q := u.Query()
		if token != "" {
			q.Set("token", token)
		}
		if targetPort > 0 {
			q.Set("port", fmt.Sprintf("%d", targetPort))
		}
		u.RawQuery = q.Encode()

		dialer := websocket.Dialer{HandshakeTimeout: 6 * time.Second}
		if !c.direct {
			dialer.Proxy = http.ProxyFromEnvironment
		}
		conn, _, err := dialer.Dial(u.String(), nil)
		if err == nil {
			return conn, c.label, nil
		}
		lastErr = err
	}
	if lastErr == nil {
		lastErr = fmt.Errorf("no relay websocket URL")
	}
	return nil, "", lastErr
}
