package main

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log"
	"net"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

type SignalMessage struct {
	Type      string          `json:"type"`
	SessionID string          `json:"session_id,omitempty"`
	DeviceID  string          `json:"device_id,omitempty"`
	ReqID     string          `json:"req_id,omitempty"`
	Payload   json.RawMessage `json:"payload,omitempty"`
	Error     string          `json:"error,omitempty"`
}

type AgentConn struct {
	DeviceID    string
	OwnerID     string
	Conn        *websocket.Conn
	mu          sync.Mutex
	ConnectedAt int64
	LastSeen    int64
	RemoteAddr  string
	SysInfo     json.RawMessage
}

func (a *AgentConn) Send(msg SignalMessage) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	_ = a.Conn.SetWriteDeadline(time.Now().Add(15 * time.Second))
	return a.Conn.WriteJSON(msg)
}

type ClientConn struct {
	SessionID   string
	DeviceID    string
	UserID      string
	Mode        string
	Conn        *websocket.Conn
	mu          sync.Mutex
	ConnectedAt int64
}

func (c *ClientConn) Send(msg SignalMessage) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	_ = c.Conn.SetWriteDeadline(time.Now().Add(15 * time.Second))
	return c.Conn.WriteJSON(msg)
}

type SSHTCPConn struct {
	StreamID string
	DeviceID string
	Conn     *websocket.Conn
	RawConn  net.Conn
	mu       sync.Mutex
}

func (s *SSHTCPConn) WriteBinary(data []byte) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.RawConn != nil {
		_ = s.RawConn.SetWriteDeadline(time.Now().Add(15 * time.Second))
		_, err := s.RawConn.Write(data)
		return err
	}
	_ = s.Conn.SetWriteDeadline(time.Now().Add(15 * time.Second))
	return s.Conn.WriteMessage(websocket.BinaryMessage, data)
}

func (s *SSHTCPConn) Close() error {
	if s.RawConn != nil {
		return s.RawConn.Close()
	}
	if s.Conn != nil {
		return s.Conn.Close()
	}
	return nil
}

type JumpDeployWaiter struct {
	OnLog func(string)
	Done  chan struct {
		OK  bool
		Msg string
	}
}

type OnlineDeviceInfo struct {
	DeviceID    string          `json:"device_id"`
	OwnerID     string          `json:"owner_id"`
	ConnectedAt int64           `json:"connected_at"`
	LastSeen    int64           `json:"last_seen"`
	RemoteAddr  string          `json:"remote_addr"`
	SysInfo     json.RawMessage `json:"sysinfo,omitempty"`
}

type Hub struct {
	mu           sync.RWMutex
	agents       map[string]*AgentConn
	sessions     map[string]*ClientConn
	httpWaiters  map[string]chan json.RawMessage
	sshStreams   map[string]*SSHTCPConn
	jumpWaiters  map[string]*JumpDeployWaiter
}

func NewHub() *Hub {
	return &Hub{
		agents:      make(map[string]*AgentConn),
		sessions:    make(map[string]*ClientConn),
		httpWaiters: make(map[string]chan json.RawMessage),
		sshStreams:  make(map[string]*SSHTCPConn),
		jumpWaiters: make(map[string]*JumpDeployWaiter),
	}
}

func randomID(prefix string) string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return prefix + hex.EncodeToString(b)
}

func (h *Hub) RegisterAgent(a *AgentConn) {
	h.mu.Lock()
	if old, ok := h.agents[a.DeviceID]; ok && old != a {
		log.Printf("[Hub] Replacing existing agent connection for device=%s", a.DeviceID)
		_ = old.Conn.Close()
	}
	h.agents[a.DeviceID] = a
	h.mu.Unlock()
	log.Printf("[Hub] Agent online: device=%s addr=%s", a.DeviceID, a.RemoteAddr)
}

func (h *Hub) UnregisterAgent(a *AgentConn) {
	h.mu.Lock()
	if cur, ok := h.agents[a.DeviceID]; ok && cur == a {
		delete(h.agents, a.DeviceID)
		log.Printf("[Hub] Agent offline: device=%s", a.DeviceID)
	}
	var affected []*ClientConn
	for _, cl := range h.sessions {
		if cl.DeviceID == a.DeviceID {
			affected = append(affected, cl)
		}
	}
	var affectedSSH []*SSHTCPConn
	for sid, st := range h.sshStreams {
		if st.DeviceID == a.DeviceID {
			affectedSSH = append(affectedSSH, st)
			delete(h.sshStreams, sid)
		}
	}
	h.mu.Unlock()

	for _, cl := range affected {
		_ = cl.Send(SignalMessage{
			Type:      "session_end",
			SessionID: cl.SessionID,
			DeviceID:  a.DeviceID,
			Error:     "agent disconnected",
		})
	}
	for _, st := range affectedSSH {
		_ = st.Close()
	}
}

func (h *Hub) BroadcastSwitchRelay() int {
	h.mu.RLock()
	list := make([]*AgentConn, 0, len(h.agents))
	for _, a := range h.agents {
		list = append(list, a)
	}
	h.mu.RUnlock()

	for _, a := range list {
		_ = a.Send(SignalMessage{Type: "switch_relay", DeviceID: a.DeviceID})
	}
	return len(list)
}

func (h *Hub) UpdateAgentStatus(deviceID string, sysinfo json.RawMessage) {
	h.mu.Lock()
	if a, ok := h.agents[deviceID]; ok {
		a.LastSeen = time.Now().UnixMilli()
		if len(sysinfo) > 0 {
			a.SysInfo = sysinfo
		}
	}
	h.mu.Unlock()
}

func (h *Hub) TouchAgent(deviceID string) {
	h.mu.Lock()
	if a, ok := h.agents[deviceID]; ok {
		a.LastSeen = time.Now().UnixMilli()
	}
	h.mu.Unlock()
}

func (h *Hub) GetOnlineDevices(ownerID string) []OnlineDeviceInfo {
	h.mu.RLock()
	defer h.mu.RUnlock()
	out := make([]OnlineDeviceInfo, 0, len(h.agents))
	for _, a := range h.agents {
		if ownerID != "" && a.OwnerID != ownerID {
			continue
		}
		out = append(out, OnlineDeviceInfo{
			DeviceID:    a.DeviceID,
			OwnerID:     a.OwnerID,
			ConnectedAt: a.ConnectedAt,
			LastSeen:    a.LastSeen,
			RemoteAddr:  a.RemoteAddr,
			SysInfo:     a.SysInfo,
		})
	}
	return out
}

func (h *Hub) AttachClient(cl *ClientConn, iceServers interface{}) (*AgentConn, bool) {
	h.mu.Lock()
	agent, ok := h.agents[cl.DeviceID]
	if !ok {
		h.mu.Unlock()
		return nil, false
	}
	h.sessions[cl.SessionID] = cl
	sysinfo := agent.SysInfo
	h.mu.Unlock()

	startPayload, _ := json.Marshal(map[string]interface{}{
		"mode":        cl.Mode,
		"user_id":     cl.UserID,
		"ice_servers": iceServers,
	})
	_ = agent.Send(SignalMessage{
		Type:      "session_start",
		SessionID: cl.SessionID,
		DeviceID:  cl.DeviceID,
		Payload:   startPayload,
	})

	readyPayload, _ := json.Marshal(map[string]interface{}{
		"sysinfo": sysinfo,
	})
	_ = cl.Send(SignalMessage{
		Type:      "peer_ready",
		SessionID: cl.SessionID,
		DeviceID:  cl.DeviceID,
		Payload:   readyPayload,
	})
	return agent, true
}

func (h *Hub) DetachClient(cl *ClientConn) {
	h.mu.Lock()
	if cur, ok := h.sessions[cl.SessionID]; ok && cur == cl {
		delete(h.sessions, cl.SessionID)
	}
	agent := h.agents[cl.DeviceID]
	h.mu.Unlock()

	if agent != nil {
		_ = agent.Send(SignalMessage{
			Type:      "session_end",
			SessionID: cl.SessionID,
			DeviceID:  cl.DeviceID,
		})
	}
}

func (h *Hub) ForwardToAgent(sessionID, deviceID string, msg SignalMessage) {
	h.mu.RLock()
	agent := h.agents[deviceID]
	h.mu.RUnlock()
	if agent == nil {
		return
	}
	msg.SessionID = sessionID
	msg.DeviceID = deviceID
	_ = agent.Send(msg)
}

func (h *Hub) ForwardToClient(sessionID string, msg SignalMessage) {
	h.mu.RLock()
	cl := h.sessions[sessionID]
	h.mu.RUnlock()
	if cl == nil {
		return
	}
	msg.SessionID = sessionID
	_ = cl.Send(msg)
}

// ProxyHTTP forwards a serialized HTTP request to an online Agent and awaits its response.
func (h *Hub) ProxyHTTP(deviceID string, reqPayload json.RawMessage, timeout time.Duration) (json.RawMessage, error) {
	h.mu.RLock()
	agent := h.agents[deviceID]
	h.mu.RUnlock()
	if agent == nil {
		return nil, errors.New("device offline")
	}

	reqID := randomID("hpr_")
	ch := make(chan json.RawMessage, 1)
	h.mu.Lock()
	h.httpWaiters[reqID] = ch
	h.mu.Unlock()
	defer func() {
		h.mu.Lock()
		delete(h.httpWaiters, reqID)
		h.mu.Unlock()
	}()

	if err := agent.Send(SignalMessage{
		Type:     "http_proxy_req",
		DeviceID: deviceID,
		ReqID:    reqID,
		Payload:  reqPayload,
	}); err != nil {
		return nil, err
	}

	select {
	case resp := <-ch:
		return resp, nil
	case <-time.After(timeout):
		return nil, errors.New("proxy timeout")
	}
}

func (h *Hub) HandleHTTPProxyResp(reqID string, payload json.RawMessage) {
	h.mu.RLock()
	ch := h.httpWaiters[reqID]
	h.mu.RUnlock()
	if ch != nil {
		select {
		case ch <- payload:
		default:
		}
	}
}

// OpenRawTCPStream opens a direct raw TCP bridge (FRP-style port forward) from ECS to target device's local_host:local_port.
func (h *Hub) OpenRawTCPStream(deviceID, localHost string, localPort int, raw net.Conn) (*SSHTCPConn, error) {
	h.mu.RLock()
	agent := h.agents[deviceID]
	h.mu.RUnlock()
	if agent == nil {
		return nil, errors.New("device offline")
	}

	streamID := randomID("frp_")
	st := &SSHTCPConn{
		StreamID: streamID,
		DeviceID: deviceID,
		RawConn:  raw,
	}
	h.mu.Lock()
	h.sshStreams[streamID] = st
	h.mu.Unlock()

	if localHost == "" {
		localHost = "127.0.0.1"
	}
	p, _ := json.Marshal(map[string]interface{}{"host": localHost, "port": localPort})
	if err := agent.Send(SignalMessage{
		Type:     "ssh_tcp_open",
		DeviceID: deviceID,
		ReqID:    streamID,
		Payload:  p,
	}); err != nil {
		h.CloseSSHTCPStream(streamID, deviceID)
		return nil, err
	}
	return st, nil
}

// OpenSSHTCPStream opens a raw TCP-over-WSS SSH bridge to target device's local SSH port.
func (h *Hub) OpenSSHTCPStream(deviceID string, sshPort int, conn *websocket.Conn) (*SSHTCPConn, error) {
	h.mu.RLock()
	agent := h.agents[deviceID]
	h.mu.RUnlock()
	if agent == nil {
		return nil, errors.New("device offline")
	}

	streamID := randomID("ssh_")
	st := &SSHTCPConn{
		StreamID: streamID,
		DeviceID: deviceID,
		Conn:     conn,
	}
	h.mu.Lock()
	h.sshStreams[streamID] = st
	h.mu.Unlock()

	p, _ := json.Marshal(map[string]interface{}{"port": sshPort})
	if err := agent.Send(SignalMessage{
		Type:     "ssh_tcp_open",
		DeviceID: deviceID,
		ReqID:    streamID,
		Payload:  p,
	}); err != nil {
		h.CloseSSHTCPStream(streamID, deviceID)
		return nil, err
	}
	return st, nil
}

func (h *Hub) SendSSHTCPToAgent(streamID, deviceID string, data []byte) error {
	h.mu.RLock()
	agent := h.agents[deviceID]
	h.mu.RUnlock()
	if agent == nil {
		return errors.New("device offline")
	}
	p, _ := json.Marshal(map[string]interface{}{
		"b64": base64.StdEncoding.EncodeToString(data),
	})
	return agent.Send(SignalMessage{
		Type:     "ssh_tcp_data",
		DeviceID: deviceID,
		ReqID:    streamID,
		Payload:  p,
	})
}

func (h *Hub) HandleSSHTCPFromAgent(msg SignalMessage) {
	h.mu.RLock()
	st := h.sshStreams[msg.ReqID]
	h.mu.RUnlock()
	if st == nil {
		return
	}
	if msg.Type == "ssh_tcp_close" {
		_ = st.Close()
		h.mu.Lock()
		delete(h.sshStreams, msg.ReqID)
		h.mu.Unlock()
		return
	}
	var body struct {
		B64 string `json:"b64"`
	}
	if err := json.Unmarshal(msg.Payload, &body); err == nil && body.B64 != "" {
		if raw, err := base64.StdEncoding.DecodeString(body.B64); err == nil {
			_ = st.WriteBinary(raw)
		}
	}
}

func (h *Hub) CloseSSHTCPStream(streamID, deviceID string) {
	h.mu.Lock()
	delete(h.sshStreams, streamID)
	agent := h.agents[deviceID]
	h.mu.Unlock()
	if agent != nil {
		_ = agent.Send(SignalMessage{
			Type:     "ssh_tcp_close",
			DeviceID: deviceID,
			ReqID:    streamID,
		})
	}
}

// RunJumpSSHDeploy delegates an SSH install task to an already-online LAN Agent.
func (h *Hub) RunJumpSSHDeploy(jumpDeviceID string, req SSHDeployRequest, onLog func(string)) (bool, string) {
	h.mu.RLock()
	agent := h.agents[jumpDeviceID]
	h.mu.RUnlock()
	if agent == nil {
		return false, "所选内网跳板设备当前离线"
	}

	reqID := randomID("jmp_")
	waiter := &JumpDeployWaiter{
		OnLog: onLog,
		Done: make(chan struct {
			OK  bool
			Msg string
		}, 1),
	}
	h.mu.Lock()
	h.jumpWaiters[reqID] = waiter
	h.mu.Unlock()
	defer func() {
		h.mu.Lock()
		delete(h.jumpWaiters, reqID)
		h.mu.Unlock()
	}()

	payload, _ := json.Marshal(req)
	if err := agent.Send(SignalMessage{
		Type:     "ssh_deploy_task",
		DeviceID: jumpDeviceID,
		ReqID:    reqID,
		Payload:  payload,
	}); err != nil {
		return false, "向跳板设备下发任务失败: " + err.Error()
	}

	select {
	case res := <-waiter.Done:
		return res.OK, res.Msg
	case <-time.After(180 * time.Second):
		return false, "跳板机部署超时（180s）"
	}
}

func (h *Hub) HandleJumpDeployMsg(msg SignalMessage) {
	h.mu.RLock()
	w := h.jumpWaiters[msg.ReqID]
	h.mu.RUnlock()
	if w == nil {
		return
	}
	if msg.Type == "ssh_deploy_log" {
		var p struct {
			Line string `json:"line"`
		}
		if err := json.Unmarshal(msg.Payload, &p); err == nil && w.OnLog != nil {
			w.OnLog(p.Line)
		}
	} else if msg.Type == "ssh_deploy_done" {
		var p struct {
			OK      bool   `json:"ok"`
			Message string `json:"message"`
		}
		_ = json.Unmarshal(msg.Payload, &p)
		select {
		case w.Done <- struct {
			OK  bool
			Msg string
		}{OK: p.OK, Msg: p.Message}:
		default:
		}
	}
}

func (h *Hub) PushAgentUpdate(deviceIDs []string, ownerID, targetVersion, controlURL, directDLURL string, force bool) []string {
	filterID := make(map[string]bool, len(deviceIDs))
	for _, id := range deviceIDs {
		if id != "" {
			filterID[id] = true
		}
	}
	payload, _ := json.Marshal(map[string]interface{}{
		"target_version": targetVersion,
		"control_url":    controlURL,
		"direct_dl_url":  directDLURL,
		"force":          force,
	})

	h.mu.RLock()
	targets := make([]*AgentConn, 0, len(h.agents))
	for _, a := range h.agents {
		if len(filterID) > 0 && !filterID[a.DeviceID] {
			continue
		}
		if ownerID != "" && a.OwnerID != ownerID {
			continue
		}
		targets = append(targets, a)
	}
	h.mu.RUnlock()

	pushed := make([]string, 0, len(targets))
	for _, a := range targets {
		if err := a.Send(SignalMessage{
			Type:     "update_agent",
			DeviceID: a.DeviceID,
			Payload:  payload,
		}); err == nil {
			pushed = append(pushed, a.DeviceID)
		}
	}
	return pushed
}

func (h *Hub) Stats() (int, int) {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return len(h.agents), len(h.sessions)
}
