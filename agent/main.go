package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/gorilla/websocket"
)

var globalActivePeerSessions atomic.Int32

type AgentConfig struct {
	ControlURL   string `json:"control_url"`
	RelayWSURL   string `json:"relay_ws_url"`
	DeviceID     string `json:"device_id"`
	DeviceSecret string `json:"device_secret"`
	DeviceName   string `json:"device_name"`
	DeviceSlug   string `json:"device_slug,omitempty"`
}

func defaultConfigPath() string {
	home, err := os.UserHomeDir()
	if err != nil {
		return "remote-agent-config.json"
	}
	return filepath.Join(home, ".remote-agent", "config.json")
}

func loadConfig(path string) (*AgentConfig, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var cfg AgentConfig
	if err := json.Unmarshal(b, &cfg); err != nil {
		return nil, err
	}
	return &cfg, nil
}

func saveConfig(path string, cfg *AgentConfig) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	b, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(path, b, 0o600)
}

func pairDevice(controlURL, pairCode, name, slug, configPath string) (*AgentConfig, error) {
	controlURL = strings.TrimRight(controlURL, "/")
	info := CollectSysInfo()
	if name == "" {
		name = info.Hostname
	}

	reqBody, _ := json.Marshal(map[string]interface{}{
		"code":    strings.TrimSpace(pairCode),
		"name":    name,
		"slug":    strings.TrimSpace(slug),
		"sysinfo": info,
	})
	client := &http.Client{Timeout: 15 * time.Second}
	resp, err := client.Post(controlURL+"/api/devices/register", "application/json", bytes.NewReader(reqBody))
	if err != nil {
		return nil, fmt.Errorf("request register failed: %w", err)
	}
	defer resp.Body.Close()

	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("register failed (%d): %s", resp.StatusCode, string(body))
	}

	var res struct {
		DeviceID     string `json:"device_id"`
		DeviceSecret string `json:"device_secret"`
		RelayWSURL   string `json:"relay_ws_url"`
		Name         string `json:"name"`
		Slug         string `json:"slug"`
	}
	if err := json.Unmarshal(body, &res); err != nil {
		return nil, fmt.Errorf("decode register response: %w", err)
	}

	cfg := &AgentConfig{
		ControlURL:   controlURL,
		RelayWSURL:   res.RelayWSURL,
		DeviceID:     res.DeviceID,
		DeviceSecret: res.DeviceSecret,
		DeviceName:   res.Name,
		DeviceSlug:   res.Slug,
	}
	if err := saveConfig(configPath, cfg); err != nil {
		return nil, fmt.Errorf("save config: %w", err)
	}
	log.Printf("[Pair] Paired successfully! device_id=%s slug=%s config=%s", cfg.DeviceID, cfg.DeviceSlug, configPath)
	return cfg, nil
}

type agentTicketResp struct {
	Token       string `json:"token"`
	RelayWSURL     string `json:"relay_ws_url"`
	DirectWSURL    string `json:"direct_ws_url"`
	DirectTLSWSURL string `json:"direct_tls_ws_url"`
	DirectTLSPin   string `json:"direct_tls_pin"`
	FallbackWS     string `json:"fallback_ws_url"`
	NodeName       string `json:"node_name"`
}

func fetchAgentTicket(cfg *AgentConfig) (*agentTicketResp, error) {
	info := CollectSysInfo()
	reqBody, _ := json.Marshal(map[string]interface{}{
		"device_id":     cfg.DeviceID,
		"device_secret": cfg.DeviceSecret,
		"sysinfo":       info,
	})
	client := &http.Client{Timeout: 15 * time.Second}
	resp, err := client.Post(strings.TrimRight(cfg.ControlURL, "/")+"/api/devices/agent-ticket", "application/json", bytes.NewReader(reqBody))
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("agent-ticket failed (%d): %s", resp.StatusCode, string(body))
	}
	var res agentTicketResp
	if err := json.Unmarshal(body, &res); err != nil {
		return nil, err
	}
	if res.RelayWSURL == "" {
		res.RelayWSURL = cfg.RelayWSURL
	}
	return &res, nil
}

func dialRelayURL(wsBase, token string, directNoProxy bool, tlsPin string) (*websocket.Conn, error) {
	u, err := url.Parse(strings.TrimRight(wsBase, "/"))
	if err != nil {
		return nil, err
	}
	if !strings.HasSuffix(u.Path, "/ws/agent") && !strings.Contains(u.Path, "/edge-ws/agent") {
		u.Path = strings.TrimRight(u.Path, "/") + "/ws/agent"
	}
	q := u.Query()
	q.Set("token", token)
	u.RawQuery = q.Encode()

	var dialer websocket.Dialer
	if directNoProxy && tlsPin != "" && strings.EqualFold(u.Scheme, "wss") {
		d, err := NewPinnedDirectWSDialer(tlsPin, 8*time.Second)
		if err != nil {
			return nil, err
		}
		dialer = d
	} else {
		dialer = websocket.Dialer{
			HandshakeTimeout: 8 * time.Second,
		}
		if !directNoProxy {
			dialer.Proxy = http.ProxyFromEnvironment
		}
	}
	conn, _, err := dialer.Dial(u.String(), nil)
	return conn, err
}

func runAgentLoop(cfg *AgentConfig, stopCh <-chan struct{}) {
	defer func() {
		CleanupPrivacyMode()
		_, _ = RestorePhysicalDisplayMode()
	}()
	HideDetachedConsole()
	SetOTABusyChecker(func() bool {
		return globalActivePeerSessions.Load() > 0 || globalActiveSSHTCPCount.Load() > 0
	})
	StartLANFingerprintServer(cfg.DeviceID, cfg.ControlURL)
	StartAutoOTAUpdater(cfg.ControlURL, stopCh)
	backoff := 2 * time.Second

	for {
		select {
		case <-stopCh:
			return
		default:
		}

		ticket, err := fetchAgentTicket(cfg)
		if err != nil {
			log.Printf("[Agent] Failed to fetch ticket: %v (retrying in %s)", err, backoff)
			select {
			case <-time.After(backoff):
			case <-stopCh:
				return
			}
			if backoff < 30*time.Second {
				backoff *= 2
			}
			continue
		}

		var conn *websocket.Conn
		// Tier-1: Pinned IP TLS 1.3 direct domestic ECS (~20ms, NO SNI, full TLS encryption!)
		if ticket.DirectTLSWSURL != "" && ticket.DirectTLSPin != "" {
			directTLSBase := strings.TrimRight(ticket.DirectTLSWSURL, "/")
			directTLSBase = strings.Replace(directTLSBase, "wss://", "https://", 1)
			SetOTADirectDLBase(directTLSBase + "/dl")
			SetOTADirectTLSPin(ticket.DirectTLSPin)

			log.Printf("[Agent] Connecting to pinned TLS domestic relay %s (node=%s device=%s)", ticket.DirectTLSWSURL, ticket.NodeName, cfg.DeviceID)
			conn, err = dialRelayURL(ticket.DirectTLSWSURL, ticket.Token, true, ticket.DirectTLSPin)
			if err != nil {
				log.Printf("[Agent] Pinned TLS domestic relay unavailable (%v), falling back...", err)
			}
		}
		// Tier-2: Plain direct domestic IPv4 ECS (~20ms)
		if conn == nil && ticket.DirectWSURL != "" {
			directDL := strings.TrimRight(ticket.DirectWSURL, "/")
			directDL = strings.Replace(directDL, "wss://", "https://", 1)
			directDL = strings.Replace(directDL, "ws://", "http://", 1)
			SetOTADirectDLBase(directDL + "/dl")
			SetOTADirectTLSPin("")

			log.Printf("[Agent] Connecting to direct domestic relay %s (node=%s device=%s)", ticket.DirectWSURL, ticket.NodeName, cfg.DeviceID)
			conn, err = dialRelayURL(ticket.DirectWSURL, ticket.Token, true, "")
			if err != nil {
				log.Printf("[Agent] Direct domestic relay unavailable (%v), falling back to %s", err, ticket.RelayWSURL)
			}
		}
		if conn == nil {
			log.Printf("[Agent] Connecting to relay %s (node=%s device=%s)", ticket.RelayWSURL, ticket.NodeName, cfg.DeviceID)
			conn, err = dialRelayURL(ticket.RelayWSURL, ticket.Token, false, "")
		}
		if conn == nil && ticket.FallbackWS != "" && ticket.FallbackWS != ticket.RelayWSURL {
			log.Printf("[Agent] Primary relay unreachable (%v), switching to CF Edge Emergency Fallback: %s", err, ticket.FallbackWS)
			conn, err = dialRelayURL(ticket.FallbackWS, ticket.Token, false, "")
		}
		if err != nil {
			log.Printf("[Agent] Relay dial error: %v (retrying in %s)", err, backoff)
			select {
			case <-time.After(backoff):
			case <-stopCh:
				return
			}
			if backoff < 30*time.Second {
				backoff *= 2
			}
			continue
		}

		backoff = 2 * time.Second
		log.Printf("[Agent] Connected! Waiting for remote desktop / SSH / service proxy sessions...")
		serveRelayConnection(conn, cfg.DeviceID, cfg.ControlURL, stopCh)
		_ = conn.Close()
		log.Printf("[Agent] Relay connection closed, refreshing active relay node...")
		select {
		case <-time.After(2 * time.Second):
		case <-stopCh:
			return
		}
	}
}

func serveRelayConnection(conn *websocket.Conn, deviceID, controlURL string, stopCh <-chan struct{}) {
	// Detect half-open TCP drops (Wi-Fi disconnect / router reboot / sleep-wake) within <= 75s
	_ = conn.SetReadDeadline(time.Now().Add(75 * time.Second))
	conn.SetPongHandler(func(string) error {
		_ = conn.SetReadDeadline(time.Now().Add(75 * time.Second))
		return nil
	})
	conn.SetPingHandler(func(appData string) error {
		_ = conn.SetReadDeadline(time.Now().Add(75 * time.Second))
		_ = conn.WriteControl(websocket.PongMessage, []byte(appData), time.Now().Add(10*time.Second))
		return nil
	})

	var writeMu sync.Mutex
	sendSig := func(msg SignalMessage) {
		msg.DeviceID = deviceID
		writeMu.Lock()
		_ = conn.SetWriteDeadline(time.Now().Add(15 * time.Second))
		err := conn.WriteJSON(msg)
		writeMu.Unlock()
		if err != nil {
			_ = conn.Close()
		}
	}

	initialInfo := CollectSysInfo()
	lastScreenCount := len(initialInfo.Screens)
	lastHasVNC := initialInfo.HasVNC
	lastHasFFmpeg := initialInfo.HasFFmpeg
	sendSig(SignalMessage{
		Type:    "status",
		Payload: mustJSON(initialInfo),
	})

	// Auto-provision standalone built-in FFmpeg in background for desktop machines (zero manual install)
	EnsureBundledFFmpegAsync(controlURL, func() {
		sendSig(SignalMessage{
			Type:    "status",
			Payload: mustJSON(CollectSysInfo()),
		})
	})

	var sessMu sync.Mutex
	sessions := make(map[string]*PeerSession)
	sshTCP := NewSSHTCPManager(sendSig)
	defer func() {
		sshTCP.CloseAll()
		sessMu.Lock()
		toClose := make([]*PeerSession, 0, len(sessions))
		for id, s := range sessions {
			delete(sessions, id)
			toClose = append(toClose, s)
		}
		sessMu.Unlock()
		for _, s := range toClose {
			s.Close()
		}
	}()

	done := make(chan struct{})
	defer close(done)

	globalClipboardSync.StartPoller(sendSig, done)

	// Dedicated FIFO queue for incoming Relay-bridged sync file chunks so seq ordering is strictly preserved
	// without stalling the WebSocket reader loop.
	syncRecvCh := make(chan SignalMessage, 64)
	go func() {
		for {
			select {
			case <-done:
				return
			case sm := <-syncRecvCh:
				HandleSyncFileRecv(sm.ReqID, sm.Payload, sendSig)
			}
		}
	}()

	go func() {
		hb := time.NewTicker(20 * time.Second)
		defer hb.Stop()
		lastStatusPush := time.Now()
		for {
			select {
			case <-hb.C:
				writeMu.Lock()
				_ = conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
				pingErr := conn.WriteMessage(websocket.PingMessage, nil)
				writeMu.Unlock()
				if pingErr != nil {
					log.Printf("[Agent] Relay ping failed (%v), reconnecting...", pingErr)
					_ = conn.Close()
					return
				}
				sendSig(SignalMessage{Type: "heartbeat"})
				cur := CollectSysInfo()
				capsChanged := len(cur.Screens) != lastScreenCount || cur.HasVNC != lastHasVNC || cur.HasFFmpeg != lastHasFFmpeg
				if capsChanged || time.Since(lastStatusPush) >= 30*time.Second {
					if capsChanged {
						lastScreenCount = len(cur.Screens)
						lastHasVNC = cur.HasVNC
						lastHasFFmpeg = cur.HasFFmpeg
						log.Printf("[Agent] Capabilities changed (screens=%d has_vnc=%v has_ffmpeg=%v), pushing updated status", lastScreenCount, lastHasVNC, lastHasFFmpeg)
					}
					lastStatusPush = time.Now()
					sendSig(SignalMessage{
						Type:    "status",
						Payload: mustJSON(cur),
					})
					if capsChanged && lastScreenCount > 0 && !lastHasFFmpeg {
						EnsureBundledFFmpegAsync(controlURL, func() {
							sendSig(SignalMessage{
								Type:    "status",
								Payload: mustJSON(CollectSysInfo()),
							})
						})
					}
				}
			case <-done:
				return
			case <-stopCh:
				_ = conn.Close()
				return
			}
		}
	}()

	for {
		var msg SignalMessage
		if err := conn.ReadJSON(&msg); err != nil {
			return
		}
		_ = conn.SetReadDeadline(time.Now().Add(75 * time.Second))
		switch msg.Type {
		case "switch_relay":
			log.Printf("[Agent] Received switch_relay instruction, reconnecting to newly active relay node...")
			return

		case "session_start":
			var p SessionStartPayload
			_ = json.Unmarshal(msg.Payload, &p)
			sid := msg.SessionID
			var ps *PeerSession
			var err error
			ps, err = NewPeerSession(sid, p.Mode, p.ICEServers, sendSig, func() {
				sessMu.Lock()
				if cur, ok := sessions[sid]; ok && cur == ps {
					delete(sessions, sid)
				}
				sessMu.Unlock()
				globalActivePeerSessions.Add(-1)
			})
			if err != nil {
				sendSig(SignalMessage{Type: "error", SessionID: sid, Error: err.Error()})
				continue
			}
			if p.Paused {
				ps.SetInitialPaused(true)
			}
			globalActivePeerSessions.Add(1)
			sessMu.Lock()
			old := sessions[sid]
			sessions[sid] = ps
			sessMu.Unlock()
			if old != nil {
				old.Close()
			}

		case "offer":
			sessMu.Lock()
			ps := sessions[msg.SessionID]
			sessMu.Unlock()
			if ps != nil {
				if err := ps.HandleOffer(msg.Payload); err != nil {
					log.Printf("[Agent] HandleOffer error: %v", err)
				}
			}

		case "ice":
			sessMu.Lock()
			ps := sessions[msg.SessionID]
			sessMu.Unlock()
			if ps != nil {
				_ = ps.HandleICE(msg.Payload)
			}

		case "term_open", "term_open_ssh", "term_in", "term_resize", "term_close":
			sessMu.Lock()
			ps := sessions[msg.SessionID]
			sessMu.Unlock()
			if ps != nil {
				ps.HandleWSSTerminal(msg.Type, msg.Payload)
			}

		case "session_end":
			sessMu.Lock()
			ps, ok := sessions[msg.SessionID]
			if ok {
				delete(sessions, msg.SessionID)
			}
			sessMu.Unlock()
			if ok && ps != nil {
				ps.Close()
			}

		case "http_proxy_req":
			go HandleHTTPProxyRequest(msg.ReqID, msg.Payload, sendSig)

		case "exec_cmd":
			go HandleExecCmd(msg.ReqID, msg.Payload, sendSig)

		case "ssh_tcp_open", "ssh_tcp_data", "ssh_tcp_close":
			sshTCP.HandleMessage(msg)

		case "ssh_deploy_task":
			go HandleJumpSSHDeployTask(msg.ReqID, msg.Payload, sendSig)

		case "wol_send":
			go HandleWoLSend(msg.ReqID, msg.Payload, sendSig)

		case "power_action":
			go HandlePowerAction(msg.ReqID, msg.Payload, sendSig)

		case "snapshot", "snapshot_req":
			go HandleSnapshot(msg.ReqID, msg.Payload, sendSig)

		case "clipboard_config":
			HandleClipboardConfig(msg.Payload)

		case "clipboard_sync":
			HandleClipboardSync(msg.Payload)

		case "sync_manifest":
			go HandleSyncManifest(msg.ReqID, msg.Payload, sendSig)

		case "sync_grant":
			go HandleSyncGrant(msg.ReqID, msg.Payload, sendSig)

		case "sync_exec":
			go HandleSyncExec(msg.ReqID, msg.Payload, sendSig)

		case "sync_file_recv":
			select {
			case syncRecvCh <- msg:
			case <-done:
			}

		case "update_agent":
			var p struct {
				TargetVersion string `json:"target_version"`
				ControlURL    string `json:"control_url"`
				DirectDLURL   string `json:"direct_dl_url"`
				Force         bool   `json:"force"`
			}
			_ = json.Unmarshal(msg.Payload, &p)
			ctrl := p.ControlURL
			if ctrl == "" {
				ctrl = controlURL
			}
			go CheckAndApplyOTA(ctrl, p.DirectDLURL, p.TargetVersion, p.Force, stopCh)
		}
	}
}

func main() {
	// Subcommands: `service ...` and `ssh-proxy <host> [port]`
	if len(os.Args) >= 2 {
		switch os.Args[1] {
		case "service":
			if err := HandleServiceCommand(os.Args[2:]); err != nil {
				fmt.Fprintf(os.Stderr, "Error: %v\n", err)
				os.Exit(1)
			}
			return
		case "install-system-service":
			fs := flag.NewFlagSet("install-system-service", flag.ExitOnError)
			cfgPath := fs.String("config", defaultConfigPath(), "Agent config path")
			_ = fs.Parse(os.Args[2:])
			if err := InstallSystemService(*cfgPath); err != nil {
				fmt.Fprintf(os.Stderr, "Error: %v\n", err)
				os.Exit(1)
			}
			return
		case "uninstall-system-service":
			if err := UninstallSystemService(); err != nil {
				fmt.Fprintf(os.Stderr, "Error: %v\n", err)
				os.Exit(1)
			}
			return
		case "service-run":
			fs := flag.NewFlagSet("service-run", flag.ExitOnError)
			cfgPath := fs.String("config", defaultConfigPath(), "Agent config path")
			_ = fs.Parse(os.Args[2:])
			SetActiveConfigPath(*cfgPath)
			if err := RunWindowsSystemService(*cfgPath); err != nil {
				fmt.Fprintf(os.Stderr, "Error: %v\n", err)
				os.Exit(1)
			}
			return
		case "ssh-proxy":
			fs := flag.NewFlagSet("ssh-proxy", flag.ExitOnError)
			ctrl := fs.String("control", "", "Control server URL")
			tok := fs.String("token", "", "SSO Bearer token (or CF_REMOTE_TOKEN env)")
			cfgPath := fs.String("config", defaultConfigPath(), "Agent config path")
			_ = fs.Parse(os.Args[2:])
			rest := fs.Args()
			if len(rest) < 1 {
				fmt.Fprintln(os.Stderr, "Usage: remote-agent ssh-proxy [-control URL] [-token TOKEN] <host> [port]")
				os.Exit(1)
			}
			port := 22
			if len(rest) >= 2 {
				if p, err := strconv.Atoi(rest[1]); err == nil && p > 0 {
					port = p
				}
			}
			if err := RunSSHProxy(*ctrl, rest[0], port, *tok, *cfgPath); err != nil {
				fmt.Fprintf(os.Stderr, "[cf-remote ssh-proxy] %v\n", err)
				os.Exit(1)
			}
			return
		case "tcp-proxy":
			fs := flag.NewFlagSet("tcp-proxy", flag.ExitOnError)
			ctrl := fs.String("control", "", "Control server URL")
			tok := fs.String("token", "", "SSO Bearer token (or CF_REMOTE_TOKEN env)")
			localPort := fs.Int("L", 0, "Local listening port (defaults to 13389 for RDP / 15900 for VNC)")
			cfgPath := fs.String("config", defaultConfigPath(), "Agent config path")
			_ = fs.Parse(os.Args[2:])
			rest := fs.Args()
			if len(rest) < 2 {
				fmt.Fprintln(os.Stderr, "Usage: remote-agent tcp-proxy [-L local_port] <r-slug.b1uegrey.xyz> <remote_port>")
				os.Exit(1)
			}
			rPort, err := strconv.Atoi(rest[1])
			if err != nil || rPort <= 0 || rPort > 65535 {
				fmt.Fprintf(os.Stderr, "Invalid remote port: %s\n", rest[1])
				os.Exit(1)
			}
			if err := RunTCPProxy(*ctrl, rest[0], rPort, *localPort, *tok, *cfgPath); err != nil {
				fmt.Fprintf(os.Stderr, "[cf-remote tcp-proxy] %v\n", err)
				os.Exit(1)
			}
			return
		case "open-url":
			if len(os.Args) < 3 {
				fmt.Fprintln(os.Stderr, "Usage: remote-agent open-url <cfremote://...>")
				os.Exit(1)
			}
			if err := RunOpenURL(os.Args[2]); err != nil {
				log.Printf("[open-url] %v", err)
				os.Exit(1)
			}
			return
		case "version", "-v", "--version":
			fmt.Println(AgentVersion)
			return
		}
	}

	controlURL := flag.String("control", "https://remote.b1uegrey.xyz", "Cloudflare control server URL")
	pairCode := flag.String("pair", "", "One-time pairing code from Web console")
	pairOnly := flag.Bool("pair-only", false, "Only pair and save config, then exit")
	deviceName := flag.String("name", "", "Custom display name for this device")
	deviceSlug := flag.String("slug", "", "Preferred subdomain slug (r-<slug>.b1uegrey.xyz)")
	configPath := flag.String("config", defaultConfigPath(), "Path to config file")
	showInfo := flag.Bool("info", false, "Print detected system info and exit")
	flag.Parse()

	SetActiveConfigPath(*configPath)

	if IsRunningAsWindowsService() {
		if err := RunWindowsSystemService(*configPath); err != nil {
			log.Fatalf("[Service] %v", err)
		}
		return
	}

	if *showInfo {
		b, _ := json.MarshalIndent(CollectSysInfo(), "", "  ")
		fmt.Println(string(b))
		return
	}

	var cfg *AgentConfig
	var err error
	if *pairCode != "" {
		cfg, err = pairDevice(*controlURL, *pairCode, *deviceName, *deviceSlug, *configPath)
		if err != nil {
			log.Fatalf("[Pair] %v", err)
		}
		if *pairOnly {
			return
		}
	} else {
		cfg, err = loadConfig(*configPath)
		if err != nil {
			log.Fatalf("[Agent] Config not found at %s. Pair first using:\n  remote-agent -control %s -pair <CODE>", *configPath, *controlURL)
		}
		if *controlURL != "" && flagWasSet("control") {
			cfg.ControlURL = strings.TrimRight(*controlURL, "/")
		}
	}

	stopCh := make(chan struct{})
	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	go func() {
		<-sigCh
		log.Printf("[Agent] Shutting down...")
		close(stopCh)
	}()

	defer func() {
		CleanupPrivacyMode()
		_, _ = RestorePhysicalDisplayMode()
	}()

	runAgentLoop(cfg, stopCh)
}

func flagWasSet(name string) bool {
	found := false
	flag.Visit(func(f *flag.Flag) {
		if f.Name == name {
			found = true
		}
	})
	return found
}
