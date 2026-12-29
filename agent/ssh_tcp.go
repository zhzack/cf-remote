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
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
)

var globalActiveSSHTCPCount atomic.Int32

type sshTCPStream struct {
	reqID     string
	connMu    sync.Mutex
	conn      net.Conn
	outCh     chan []byte
	closeCh   chan struct{}
	closeOnce sync.Once
}

func (s *sshTCPStream) SetConn(c net.Conn) bool {
	s.connMu.Lock()
	defer s.connMu.Unlock()
	select {
	case <-s.closeCh:
		_ = c.Close()
		return false
	default:
		s.conn = c
		return true
	}
}

func (s *sshTCPStream) Enqueue(data []byte) bool {
	select {
	case <-s.closeCh:
		return false
	default:
	}
	select {
	case <-s.closeCh:
		return false
	case s.outCh <- data:
		return true
	default:
		return false
	}
}

func (s *sshTCPStream) Close() {
	s.closeOnce.Do(func() {
		close(s.closeCh)
		s.connMu.Lock()
		c := s.conn
		s.conn = nil
		s.connMu.Unlock()
		if c != nil {
			_ = c.Close()
		}
	})
}

type SSHTCPManager struct {
	mu      sync.Mutex
	conns   map[string]*sshTCPStream
	sendSig func(SignalMessage)
}

func NewSSHTCPManager(sendSig func(SignalMessage)) *SSHTCPManager {
	return &SSHTCPManager{
		conns:   make(map[string]*sshTCPStream),
		sendSig: sendSig,
	}
}

func (m *SSHTCPManager) ActiveCount() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.conns)
}

func (m *SSHTCPManager) removeStream(reqID string, target *sshTCPStream) bool {
	m.mu.Lock()
	cur, ok := m.conns[reqID]
	if ok && (target == nil || cur == target) {
		delete(m.conns, reqID)
		m.mu.Unlock()
		globalActiveSSHTCPCount.Add(-1)
		cur.Close()
		return true
	}
	m.mu.Unlock()
	return false
}

func (m *SSHTCPManager) dialAndPump(st *sshTCPStream, rawPayload json.RawMessage) {
	reqID := st.reqID
	var p struct {
		Host string `json:"host"`
		Port int    `json:"port"`
	}
	_ = json.Unmarshal(rawPayload, &p)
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
		if m.removeStream(reqID, st) {
			m.sendSig(SignalMessage{Type: "ssh_tcp_close", ReqID: reqID, Error: err.Error()})
		}
		return
	}
	if !st.SetConn(c) {
		return
	}

	// Dedicated writer goroutine (prevents slow local TCP writes from stalling Agent WS read loop)
	go func() {
		defer func() {
			if m.removeStream(reqID, st) {
				m.sendSig(SignalMessage{Type: "ssh_tcp_close", ReqID: reqID})
			}
		}()
		for {
			select {
			case <-st.closeCh:
				return
			case data := <-st.outCh:
				_ = c.SetWriteDeadline(time.Now().Add(15 * time.Second))
				if _, wErr := c.Write(data); wErr != nil {
					return
				}
			}
		}
	}()

	// Reader goroutine: local TCP -> Relay Agent WS
	go func() {
		defer func() {
			if m.removeStream(reqID, st) {
				m.sendSig(SignalMessage{Type: "ssh_tcp_close", ReqID: reqID})
			}
		}()
		buf := make([]byte, 16384)
		for {
			n, rErr := c.Read(buf)
			if n > 0 {
				m.sendSig(SignalMessage{
					Type:  "ssh_tcp_data",
					ReqID: reqID,
					Payload: mustJSON(map[string]string{
						"b64": base64.StdEncoding.EncodeToString(buf[:n]),
					}),
				})
			}
			if rErr != nil {
				return
			}
		}
	}()
}

func (m *SSHTCPManager) HandleMessage(msg SignalMessage) {
	switch msg.Type {
	case "ssh_tcp_open":
		// Register stream synchronously BEFORE dialing so client-speaks-first protocols (RDP X.224, HTTP, etc.)
		// never drop initial ssh_tcp_data frames arriving immediately behind ssh_tcp_open.
		st := &sshTCPStream{
			reqID:   msg.ReqID,
			outCh:   make(chan []byte, 128),
			closeCh: make(chan struct{}),
		}
		m.mu.Lock()
		if old, exists := m.conns[msg.ReqID]; exists {
			old.Close()
		} else {
			globalActiveSSHTCPCount.Add(1)
		}
		m.conns[msg.ReqID] = st
		m.mu.Unlock()
		go m.dialAndPump(st, msg.Payload)

	case "ssh_tcp_data":
		m.mu.Lock()
		st := m.conns[msg.ReqID]
		m.mu.Unlock()
		if st == nil {
			return
		}
		var p struct {
			B64 string `json:"b64"`
		}
		if err := json.Unmarshal(msg.Payload, &p); err == nil && p.B64 != "" {
			if raw, err := base64.StdEncoding.DecodeString(p.B64); err == nil {
				if !st.Enqueue(raw) {
					if m.removeStream(msg.ReqID, st) {
						go m.sendSig(SignalMessage{Type: "ssh_tcp_close", ReqID: msg.ReqID})
					}
				}
			}
		}

	case "ssh_tcp_close":
		m.removeStream(msg.ReqID, nil)
	}
}

func (m *SSHTCPManager) CloseAll() {
	m.mu.Lock()
	removed := len(m.conns)
	for id, st := range m.conns {
		st.Close()
		delete(m.conns, id)
	}
	m.mu.Unlock()
	if removed > 0 {
		globalActiveSSHTCPCount.Add(-int32(removed))
	}
}

// attachWSKeepalive sets 90s read deadlines, Pong/Ping handlers, and a 25s Ping heartbeat goroutine.
func attachWSKeepalive(wsConn *websocket.Conn, writeMu *sync.Mutex) func() {
	_ = wsConn.SetReadDeadline(time.Now().Add(90 * time.Second))
	wsConn.SetPongHandler(func(string) error {
		return wsConn.SetReadDeadline(time.Now().Add(90 * time.Second))
	})
	wsConn.SetPingHandler(func(appData string) error {
		_ = wsConn.SetReadDeadline(time.Now().Add(90 * time.Second))
		writeMu.Lock()
		_ = wsConn.SetWriteDeadline(time.Now().Add(10 * time.Second))
		err := wsConn.WriteMessage(websocket.PongMessage, []byte(appData))
		writeMu.Unlock()
		return err
	})

	stopCh := make(chan struct{})
	var stopOnce sync.Once
	go func() {
		tk := time.NewTicker(25 * time.Second)
		defer tk.Stop()
		for {
			select {
			case <-tk.C:
				writeMu.Lock()
				_ = wsConn.SetWriteDeadline(time.Now().Add(10 * time.Second))
				err := wsConn.WriteMessage(websocket.PingMessage, nil)
				writeMu.Unlock()
				if err != nil {
					_ = wsConn.Close()
					return
				}
			case <-stopCh:
				return
			}
		}
	}()

	return func() {
		stopOnce.Do(func() { close(stopCh) })
	}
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
		DeviceID       string          `json:"device_id"`
		LANIPs         []string        `json:"lan_ips"`
		LANPort        int             `json:"lan_port"`
		SSHPort        int             `json:"ssh_port"`
		WSURL          string          `json:"ws_url"`
		DirectWSURL    string          `json:"direct_ws_url"`
		DirectTLSWSURL string          `json:"direct_tls_ws_url"`
		DirectTLSPin   string          `json:"direct_tls_pin"`
		Token          string          `json:"token"`
		P2PToken       string          `json:"p2p_token"`
		P2PWSBase      string          `json:"p2p_ws_base"`
		P2PDirectWS    string          `json:"p2p_direct_ws"`
		P2PDirectTLSWS string          `json:"p2p_direct_tls_ws"`
		ICEServers     []ICEServerJSON `json:"ice_servers"`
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

	// 2. Try Pinned IP TLS Domestic ECS (~20ms encrypted!), then Plain Direct ECS, then Cloud WSS fallback
	wsConn, routeLabel, err := dialSSHTCPBest(resolved.DirectTLSWSURL, resolved.DirectTLSPin, resolved.DirectWSURL, resolved.WSURL, resolved.Token, targetPort)
	if err != nil {
		return fmt.Errorf("wss ssh dial failed: %w", err)
	}
	fmt.Fprintf(os.Stderr, "[cf-remote] %s SSH tunnel -> %s\n", routeLabel, host)
	defer wsConn.Close()

	var wsWriteMu sync.Mutex
	stopKeepalive := attachWSKeepalive(wsConn, &wsWriteMu)
	defer stopKeepalive()

	done := make(chan struct{}, 2)
	go func() {
		buf := make([]byte, 16384)
		for {
			n, err := os.Stdin.Read(buf)
			if n > 0 {
				wsWriteMu.Lock()
				_ = wsConn.SetWriteDeadline(time.Now().Add(15 * time.Second))
				wErr := wsConn.WriteMessage(websocket.BinaryMessage, buf[:n])
				wsWriteMu.Unlock()
				if wErr != nil {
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
			_ = wsConn.SetReadDeadline(time.Now().Add(90 * time.Second))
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
		DeviceID       string          `json:"device_id"`
		LANIPs         []string        `json:"lan_ips"`
		LANPort        int             `json:"lan_port"`
		WSURL          string          `json:"ws_url"`
		DirectWSURL    string          `json:"direct_ws_url"`
		DirectTLSWSURL string          `json:"direct_tls_ws_url"`
		DirectTLSPin   string          `json:"direct_tls_pin"`
		Token          string          `json:"token"`
		P2PToken       string          `json:"p2p_token"`
		P2PWSBase      string          `json:"p2p_ws_base"`
		P2PDirectWS    string          `json:"p2p_direct_ws"`
		P2PDirectTLSWS string          `json:"p2p_direct_tls_ws"`
		ICEServers     []ICEServerJSON `json:"ice_servers"`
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
			resolved.P2PDirectTLSWS,
			resolved.DirectTLSPin,
			resolved.P2PDirectWS,
			resolved.P2PWSBase,
			resolved.P2PToken,
			resolved.ICEServers,
			"127.0.0.1",
			remotePort,
		); err == nil {
			return nil
		} else {
			log.Printf("[tcp-proxy] Tier-2 P2P XTCP fallback (%v), using Tier-3 pinned TLS domestic ECS", err)
		}
	}

	// Tier 3 (20ms pinned TLS domestic ECS) -> Plain Direct -> Tier 4 (cloudflared WSS fallback)
	wsConn, routeLabel, err := dialSSHTCPBest(resolved.DirectTLSWSURL, resolved.DirectTLSPin, resolved.DirectWSURL, resolved.WSURL, resolved.Token, remotePort)
	if err != nil {
		return err
	}
	log.Printf("[tcp-proxy] %s -> %s:%d", routeLabel, host, remotePort)
	defer wsConn.Close()

	var wsWriteMu sync.Mutex
	stopKeepalive := attachWSKeepalive(wsConn, &wsWriteMu)
	defer stopKeepalive()

	done := make(chan struct{}, 2)
	go func() {
		buf := make([]byte, 32768)
		for {
			n, err := clientConn.Read(buf)
			if n > 0 {
				wsWriteMu.Lock()
				_ = wsConn.SetWriteDeadline(time.Now().Add(15 * time.Second))
				wErr := wsConn.WriteMessage(websocket.BinaryMessage, buf[:n])
				wsWriteMu.Unlock()
				if wErr != nil {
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
			_ = wsConn.SetReadDeadline(time.Now().Add(90 * time.Second))
			if mt == websocket.BinaryMessage || mt == websocket.TextMessage {
				_ = clientConn.SetWriteDeadline(time.Now().Add(15 * time.Second))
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

func dialSSHTCPBest(directTLSWSURL, tlsPin, directWSURL, fallbackWSURL, token string, targetPort int) (*websocket.Conn, string, error) {
	type cand struct {
		raw    string
		label  string
		direct bool
		pin    string
	}
	var cands []cand
	if strings.TrimSpace(directTLSWSURL) != "" && strings.TrimSpace(tlsPin) != "" {
		cands = append(cands, cand{directTLSWSURL, "Tier-3 Pinned TLS Domestic ECS (20ms)", true, tlsPin})
	}
	if strings.TrimSpace(directWSURL) != "" {
		cands = append(cands, cand{directWSURL, "Tier-3 Direct Domestic ECS (20ms)", true, ""})
	}
	if strings.TrimSpace(fallbackWSURL) != "" && fallbackWSURL != directWSURL && fallbackWSURL != directTLSWSURL {
		cands = append(cands, cand{fallbackWSURL, "Tier-4 Cloud WSS", false, ""})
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

		var dialer websocket.Dialer
		if c.direct && c.pin != "" && strings.EqualFold(u.Scheme, "wss") {
			d, err := NewPinnedDirectWSDialer(c.pin, 6*time.Second)
			if err != nil {
				lastErr = err
				continue
			}
			dialer = d
		} else {
			dialer = websocket.Dialer{HandshakeTimeout: 6 * time.Second}
			if !c.direct {
				dialer.Proxy = http.ProxyFromEnvironment
			}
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
