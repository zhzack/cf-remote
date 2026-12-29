package main

import (
	"context"
	"encoding/json"
	"flag"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/gorilla/websocket"
)

var upgrader = websocket.Upgrader{
	ReadBufferSize:  16384,
	WriteBufferSize: 16384,
	CheckOrigin:     func(r *http.Request) bool { return true },
}

func envOrDefault(key, def string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return def
}

func envIntOrDefault(key string, def int) int {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			return n
		}
	}
	return def
}

func clientIP(r *http.Request) string {
	if cfip := r.Header.Get("CF-Connecting-IP"); cfip != "" {
		return strings.TrimSpace(cfip)
	}
	if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
		parts := strings.Split(xff, ",")
		return strings.TrimSpace(parts[0])
	}
	if xri := r.Header.Get("X-Real-IP"); xri != "" {
		return strings.TrimSpace(xri)
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err == nil {
		return host
	}
	return r.RemoteAddr
}

func main() {
	listenAddr := flag.String("listen", envOrDefault("LISTEN_ADDR", "127.0.0.1:8790"), "HTTP/WS listen address")
	relaySecret := flag.String("relay-secret", envOrDefault("RELAY_SECRET", "rc_dev_relay_secret_change_me"), "Shared HMAC secret with Cloudflare Worker")
	turnSecret := flag.String("turn-secret", envOrDefault("TURN_SECRET", "rc_dev_turn_secret_change_me"), "Shared HMAC secret for TURN credentials")
	publicIP := flag.String("public-ip", envOrDefault("PUBLIC_IP", ""), "Public IPv4 for TURN server")
	turnPort := flag.Int("turn-port", envIntOrDefault("TURN_PORT", 3478), "TURN UDP/TCP port")
	turnRealm := flag.String("turn-realm", envOrDefault("TURN_REALM", "relay.b1uegrey.xyz"), "TURN realm")
	turnMinPort := flag.Int("turn-min-port", envIntOrDefault("TURN_MIN_PORT", 49152), "TURN relay min UDP port")
	turnMaxPort := flag.Int("turn-max-port", envIntOrDefault("TURN_MAX_PORT", 49352), "TURN relay max UDP port")
	dlDir := flag.String("dl-dir", envOrDefault("DOWNLOAD_DIR", "/opt/remote-relay/downloads"), "Cached release binaries directory")
	githubRepo := flag.String("github-repo", envOrDefault("GITHUB_REPO", "zhzack/cf-remote"), "GitHub repo for binary release sync")
	frpPort := flag.Int("frp-port", envIntOrDefault("FRP_BIND_PORT", 7000), "Embedded native frps bind port (0 to disable)")
	frpToken := flag.String("frp-token", envOrDefault("FRP_AUTH_TOKEN", ""), "Embedded native frps auth.token (defaults to RELAY_SECRET)")
	frpAdminPort := flag.Int("frp-admin-port", envIntOrDefault("FRP_ADMIN_PORT", 17500), "Embedded frps localhost-only internal API port")
	flag.Parse()

	hub := NewHub()
	pfMgr := NewPortForwardManager(hub)
	relCache := NewReleaseCache(*dlDir, *githubRepo)

	var frpsSrv *EmbeddedFRPS
	if *frpPort > 0 {
		tok := strings.TrimSpace(*frpToken)
		if tok == "" {
			tok = *relaySecret
		}
		srv, err := StartEmbeddedFRPS(EmbeddedFRPSConfig{
			BindPort:  *frpPort,
			AuthToken: tok,
			AdminPort: *frpAdminPort,
		})
		if err != nil {
			log.Printf("[FRPS] Failed to start embedded frps on :%d: %v", *frpPort, err)
		} else {
			frpsSrv = srv
		}
	} else {
		log.Printf("[FRPS] Embedded frps disabled (FRP_BIND_PORT=0)")
	}

	var turnCloser interface{ Close() error }
	if *publicIP != "" {
		srv, err := StartTURNServer(TURNConfig{
			PublicIP:  *publicIP,
			Port:      *turnPort,
			Realm:     *turnRealm,
			Secret:    *turnSecret,
			MinPort:   uint16(*turnMinPort),
			MaxPort:   uint16(*turnMaxPort),
			EnableTCP: true,
		})
		if err != nil {
			log.Fatalf("[TURN] Failed to start: %v", err)
		}
		turnCloser = srv
	} else {
		log.Printf("[TURN] Disabled (set PUBLIC_IP to enable embedded STUN/TURN)")
	}

	requireInternal := func(w http.ResponseWriter, r *http.Request) bool {
		if r.Header.Get("X-Relay-Secret") != *relaySecret {
			http.Error(w, `{"error":"unauthorized"}`, http.StatusUnauthorized)
			return false
		}
		return true
	}

	mux := http.NewServeMux()

	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		agents, sessions := hub.Stats()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]interface{}{
			"ok":            true,
			"online_agents": agents,
			"sessions":      sessions,
			"turn_enabled":  *publicIP != "",
			"frps_enabled":  frpsSrv != nil,
			"frps_port":     *frpPort,
			"cached_tag":    relCache.CachedTag(),
			"cached_files":  relCache.ListFiles(),
			"ts":            time.Now().UnixMilli(),
		})
	})

	// Cached binary downloads for fast domestic installation
	mux.HandleFunc("/dl/", relCache.ServeDownload)

	// Sync latest release binaries from GitHub Releases into local cache
	mux.HandleFunc("/internal/sync-release", func(w http.ResponseWriter, r *http.Request) {
		if !requireInternal(w, r) {
			return
		}
		var body struct {
			Tag        string `json:"tag"`
			ControlURL string `json:"control_url"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		res, err := relCache.SyncFromGitHub(body.Tag, body.ControlURL)
		w.Header().Set("Content-Type", "application/json")
		if err != nil {
			w.WriteHeader(http.StatusBadGateway)
			_ = json.NewEncoder(w).Encode(map[string]interface{}{"ok": false, "error": err.Error()})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]interface{}{"ok": true, "result": res})
	})

	// Notify all online agents to reconnect and pick up the newly activated relay node
	mux.HandleFunc("/internal/switch-relay", func(w http.ResponseWriter, r *http.Request) {
		if !requireInternal(w, r) {
			return
		}
		notified := hub.BroadcastSwitchRelay()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]interface{}{"ok": true, "notified": notified})
	})

	// Push OTA self-update instruction to specific or all online agents
	mux.HandleFunc("/internal/push-update", func(w http.ResponseWriter, r *http.Request) {
		if !requireInternal(w, r) {
			return
		}
		var body struct {
			DeviceIDs     []string `json:"device_ids"`
			OwnerID       string   `json:"owner_id"`
			TargetVersion string   `json:"target_version"`
			ControlURL    string   `json:"control_url"`
			DirectDLURL   string   `json:"direct_dl_url"`
			Force         bool     `json:"force"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		pushed := hub.PushAgentUpdate(body.DeviceIDs, body.OwnerID, body.TargetVersion, body.ControlURL, body.DirectDLURL, body.Force)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]interface{}{
			"ok":     true,
			"pushed": pushed,
			"count":  len(pushed),
		})
	})

	// Built-in FRP-style TCP port forwarding management
	mux.HandleFunc("/internal/port-forwards/sync", func(w http.ResponseWriter, r *http.Request) {
		if !requireInternal(w, r) {
			return
		}
		var body struct {
			Rules []PortForwardRule `json:"rules"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			http.Error(w, `{"error":"invalid body"}`, http.StatusBadRequest)
			return
		}
		statuses := pfMgr.SyncRules(body.Rules)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]interface{}{
			"ok":       true,
			"statuses": statuses,
		})
	})

	mux.HandleFunc("/internal/port-forwards/status", func(w http.ResponseWriter, r *http.Request) {
		if !requireInternal(w, r) {
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]interface{}{
			"ok":       true,
			"statuses": pfMgr.Status(),
		})
	})

	// Embedded native frps live status & proxies
	mux.HandleFunc("/internal/frps/status", func(w http.ResponseWriter, r *http.Request) {
		if !requireInternal(w, r) {
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(frpsSrv.Status())
	})

	// Online devices snapshot
	mux.HandleFunc("/internal/online", func(w http.ResponseWriter, r *http.Request) {
		if !requireInternal(w, r) {
			return
		}
		ownerID := r.URL.Query().Get("owner_id")
		devices := hub.GetOnlineDevices(ownerID)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]interface{}{
			"devices": devices,
			"ts":      time.Now().UnixMilli(),
		})
	})

	// Reverse proxy HTTP request through an online Agent to a local service
	mux.HandleFunc("/internal/proxy-http", func(w http.ResponseWriter, r *http.Request) {
		if !requireInternal(w, r) {
			return
		}
		deviceID := r.URL.Query().Get("device_id")
		if deviceID == "" {
			http.Error(w, `{"error":"missing device_id"}`, http.StatusBadRequest)
			return
		}
		rawReq, err := io.ReadAll(io.LimitReader(r.Body, 16*1024*1024))
		if err != nil {
			http.Error(w, `{"error":"read body failed"}`, http.StatusBadRequest)
			return
		}
		respPayload, err := hub.ProxyHTTP(deviceID, json.RawMessage(rawReq), 30*time.Second)
		w.Header().Set("Content-Type", "application/json")
		if err != nil {
			w.WriteHeader(http.StatusBadGateway)
			_ = json.NewEncoder(w).Encode(map[string]interface{}{"error": err.Error()})
			return
		}
		_, _ = w.Write(respPayload)
	})

	// SSH probe & SSH one-click deploy (direct ECS or LAN jump-host Agent)
	mux.HandleFunc("/internal/ssh-probe", func(w http.ResponseWriter, r *http.Request) {
		if !requireInternal(w, r) {
			return
		}
		handleSSHProbe(w, r)
	})
	mux.HandleFunc("/internal/ssh-deploy", func(w http.ResponseWriter, r *http.Request) {
		if !requireInternal(w, r) {
			return
		}
		handleSSHDeploy(hub, w, r)
	})

	// Agent WebSocket endpoint
	mux.HandleFunc("/ws/agent", func(w http.ResponseWriter, r *http.Request) {
		token := r.URL.Query().Get("token")
		ticket, err := VerifyTicket(token, *relaySecret)
		if err != nil || ticket.Kind != "agent" || ticket.DeviceID == "" {
			http.Error(w, "unauthorized agent ticket", http.StatusUnauthorized)
			return
		}

		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			log.Printf("[WS/Agent] upgrade failed: %v", err)
			return
		}
		conn.SetReadLimit(16 * 1024 * 1024)
		_ = conn.SetReadDeadline(time.Now().Add(90 * time.Second))
		conn.SetPongHandler(func(string) error {
			hub.TouchAgent(ticket.DeviceID)
			return conn.SetReadDeadline(time.Now().Add(90 * time.Second))
		})

		now := time.Now().UnixMilli()
		agent := &AgentConn{
			DeviceID:    ticket.DeviceID,
			OwnerID:     ticket.OwnerID,
			Conn:        conn,
			ConnectedAt: now,
			LastSeen:    now,
			RemoteAddr:  clientIP(r),
		}
		hub.RegisterAgent(agent)
		defer func() {
			hub.UnregisterAgent(agent)
			_ = conn.Close()
		}()

		stopPing := make(chan struct{})
		go func() {
			ticker := time.NewTicker(30 * time.Second)
			defer ticker.Stop()
			for {
				select {
				case <-ticker.C:
					agent.mu.Lock()
					_ = conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
					err := conn.WriteMessage(websocket.PingMessage, nil)
					agent.mu.Unlock()
					if err != nil {
						return
					}
				case <-stopPing:
					return
				}
			}
		}()
		defer close(stopPing)

		for {
			var msg SignalMessage
			if err := conn.ReadJSON(&msg); err != nil {
				return
			}
			_ = conn.SetReadDeadline(time.Now().Add(90 * time.Second))
			switch msg.Type {
			case "status":
				hub.UpdateAgentStatus(agent.DeviceID, msg.Payload)
			case "heartbeat":
				hub.TouchAgent(agent.DeviceID)
			case "answer", "offer", "ice", "term_out", "term_exit", "error":
				if msg.SessionID != "" {
					hub.ForwardToClient(msg.SessionID, msg)
				}
			case "http_proxy_resp":
				if msg.ReqID != "" {
					hub.HandleHTTPProxyResp(msg.ReqID, msg.Payload)
				}
			case "ssh_tcp_data", "ssh_tcp_close":
				if msg.ReqID != "" {
					hub.HandleSSHTCPFromAgent(msg)
				}
			case "ssh_deploy_log", "ssh_deploy_done":
				if msg.ReqID != "" {
					hub.HandleJumpDeployMsg(msg)
				}
			}
		}
	})

	// Browser Client WebSocket endpoint
	mux.HandleFunc("/ws/client", func(w http.ResponseWriter, r *http.Request) {
		token := r.URL.Query().Get("token")
		ticket, err := VerifyTicket(token, *relaySecret)
		if err != nil || ticket.Kind != "client" || ticket.DeviceID == "" || ticket.SessionID == "" {
			http.Error(w, "unauthorized client ticket", http.StatusUnauthorized)
			return
		}

		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		conn.SetReadLimit(2 * 1024 * 1024)
		_ = conn.SetReadDeadline(time.Now().Add(90 * time.Second))
		conn.SetPongHandler(func(string) error {
			return conn.SetReadDeadline(time.Now().Add(90 * time.Second))
		})

		mode := ticket.Mode
		if mode == "" {
			mode = "full"
		}
		cl := &ClientConn{
			SessionID:   ticket.SessionID,
			DeviceID:    ticket.DeviceID,
			UserID:      ticket.UserID,
			Mode:        mode,
			Conn:        conn,
			ConnectedAt: time.Now().UnixMilli(),
		}

		_, ok := hub.AttachClient(cl, ticket.ICEServers)
		if !ok {
			_ = cl.Send(SignalMessage{
				Type:      "error",
				SessionID: cl.SessionID,
				DeviceID:  cl.DeviceID,
				Error:     "device offline",
			})
			_ = conn.Close()
			return
		}
		defer func() {
			hub.DetachClient(cl)
			_ = conn.Close()
		}()

		stopPing := make(chan struct{})
		go func() {
			ticker := time.NewTicker(30 * time.Second)
			defer ticker.Stop()
			for {
				select {
				case <-ticker.C:
					cl.mu.Lock()
					_ = conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
					err := conn.WriteMessage(websocket.PingMessage, nil)
					cl.mu.Unlock()
					if err != nil {
						return
					}
				case <-stopPing:
					return
				}
			}
		}()
		defer close(stopPing)

		for {
			var msg SignalMessage
			if err := conn.ReadJSON(&msg); err != nil {
				return
			}
			_ = conn.SetReadDeadline(time.Now().Add(90 * time.Second))
			switch msg.Type {
			case "offer", "answer", "ice", "term_open", "term_open_ssh", "term_in", "term_resize", "term_close":
				hub.ForwardToAgent(cl.SessionID, cl.DeviceID, msg)
			case "heartbeat":
			}
		}
	})

	// Raw TCP-over-WSS SSH proxy endpoint (for native `ssh user@r-<slug>.b1uegrey.xyz`)
	mux.HandleFunc("/ws/ssh-tcp", func(w http.ResponseWriter, r *http.Request) {
		token := r.URL.Query().Get("token")
		ticket, err := VerifyTicket(token, *relaySecret)
		if err != nil || ticket.Kind != "ssh_tcp" || ticket.DeviceID == "" {
			http.Error(w, "unauthorized ssh_tcp ticket", http.StatusUnauthorized)
			return
		}
		sshPort := 22
		if pStr := r.URL.Query().Get("port"); pStr != "" {
			if n, err := strconv.Atoi(pStr); err == nil && n > 0 && n <= 65535 {
				sshPort = n
			}
		}

		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		st, err := hub.OpenSSHTCPStream(ticket.DeviceID, sshPort, conn)
		if err != nil {
			_ = conn.WriteMessage(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseTryAgainLater, err.Error()))
			_ = conn.Close()
			return
		}
		defer func() {
			hub.CloseSSHTCPStream(st.StreamID, ticket.DeviceID)
			_ = conn.Close()
		}()

		for {
			mt, data, err := conn.ReadMessage()
			if err != nil {
				return
			}
			if mt == websocket.BinaryMessage || mt == websocket.TextMessage {
				if err := hub.SendSSHTCPToAgent(st.StreamID, ticket.DeviceID, data); err != nil {
					return
				}
			}
		}
	})

	server := &http.Server{
		Addr:              *listenAddr,
		Handler:           mux,
		ReadHeaderTimeout: 10 * time.Second,
	}

	go func() {
		log.Printf("[Relay] HTTP/WSS signaling & proxy server listening on %s (dl=%s)", *listenAddr, *dlDir)
		if err := server.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("[Relay] ListenAndServe failed: %v", err)
		}
	}()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	<-sigCh
	log.Printf("[Relay] Shutting down...")

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = server.Shutdown(ctx)
	if frpsSrv != nil {
		_ = frpsSrv.Close()
	}
	if turnCloser != nil {
		_ = turnCloser.Close()
	}
}
