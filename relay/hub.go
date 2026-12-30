package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log"
	"net"
	"sort"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/gorilla/websocket"
)

var (
	ErrDeviceOffline     = errors.New("device offline")
	ErrAgentDisconnected = errors.New("agent disconnected")
)

const (
	maxClipboardPushBytes         = 256 * 1024
	maxClipboardHistoryEntryBytes = 64 * 1024
	maxClipboardHistoryPerOwner   = 30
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
	Name        string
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
	StreamID   string
	DeviceID   string
	Conn       *websocket.Conn
	RawConn    net.Conn
	mu         sync.Mutex
	outCh      chan []byte
	closeCh    chan struct{}
	closeOnce  sync.Once
	onWriteErr func()
}

func newSSHTCPConn(streamID, deviceID string, ws *websocket.Conn, raw net.Conn, onWriteErr func()) *SSHTCPConn {
	s := &SSHTCPConn{
		StreamID:   streamID,
		DeviceID:   deviceID,
		Conn:       ws,
		RawConn:    raw,
		outCh:      make(chan []byte, 128),
		closeCh:    make(chan struct{}),
		onWriteErr: onWriteErr,
	}
	go s.writeLoop()
	return s
}

func (s *SSHTCPConn) writeLoop() {
	for {
		select {
		case <-s.closeCh:
			return
		case data := <-s.outCh:
			if err := s.writeBinaryDirect(data); err != nil {
				_ = s.Close()
				if s.onWriteErr != nil {
					s.onWriteErr()
				}
				return
			}
		}
	}
}

func (s *SSHTCPConn) writeBinaryDirect(data []byte) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.RawConn != nil {
		_ = s.RawConn.SetWriteDeadline(time.Now().Add(15 * time.Second))
		_, err := s.RawConn.Write(data)
		return err
	}
	if s.Conn != nil {
		_ = s.Conn.SetWriteDeadline(time.Now().Add(15 * time.Second))
		return s.Conn.WriteMessage(websocket.BinaryMessage, data)
	}
	return errors.New("stream has no underlying connection")
}

func (s *SSHTCPConn) WritePing() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.Conn == nil {
		return errors.New("not a websocket stream")
	}
	_ = s.Conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
	return s.Conn.WriteMessage(websocket.PingMessage, nil)
}

// Enqueue performs a non-blocking handoff to the stream's dedicated writer goroutine.
// Returns false if the stream is closed or its outbound queue is full (slow consumer).
func (s *SSHTCPConn) Enqueue(data []byte) bool {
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

func (s *SSHTCPConn) Close() error {
	var err error
	s.closeOnce.Do(func() {
		close(s.closeCh)
		if s.RawConn != nil {
			err = s.RawConn.Close()
		} else if s.Conn != nil {
			err = s.Conn.Close()
		}
	})
	return err
}

type httpProxyWaiter struct {
	DeviceID string
	Ch       chan json.RawMessage
}

type execWaiter struct {
	DeviceID string
	Ch       chan json.RawMessage
}

type rpcWaiter struct {
	DeviceID string
	Ch       chan json.RawMessage
}

type ClipboardOwnerConfig struct {
	Enabled   bool
	DeviceIDs map[string]bool // empty means all devices of the owner when Enabled is true
}

type ClipboardEntry struct {
	ID             string `json:"id"`
	Text           string `json:"text"`
	Hash           string `json:"hash"`
	FromDeviceID   string `json:"from_device_id"`
	FromDeviceName string `json:"from_device_name"`
	Ts             int64  `json:"ts"`
	Truncated      bool   `json:"truncated,omitempty"`
}

type JumpDeployWaiter struct {
	DeviceID string
	OnLog    func(string)
	Done     chan struct {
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
	mu               sync.RWMutex
	agents           map[string]*AgentConn
	sessions         map[string]*ClientConn
	httpWaiters      map[string]*httpProxyWaiter
	execWaiters      map[string]*execWaiter
	rpcWaiters       map[string]*rpcWaiter
	sshStreams       map[string]*SSHTCPConn
	jumpWaiters      map[string]*JumpDeployWaiter
	clipboardConfigs map[string]*ClipboardOwnerConfig
	clipboardHistory map[string][]ClipboardEntry
}

func NewHub() *Hub {
	return &Hub{
		agents:           make(map[string]*AgentConn),
		sessions:         make(map[string]*ClientConn),
		httpWaiters:      make(map[string]*httpProxyWaiter),
		execWaiters:      make(map[string]*execWaiter),
		rpcWaiters:       make(map[string]*rpcWaiter),
		sshStreams:       make(map[string]*SSHTCPConn),
		jumpWaiters:      make(map[string]*JumpDeployWaiter),
		clipboardConfigs: make(map[string]*ClipboardOwnerConfig),
		clipboardHistory: make(map[string][]ClipboardEntry),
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
	clipEnabled := h.isClipboardEnabledLocked(a.OwnerID, a.DeviceID)
	h.mu.Unlock()
	log.Printf("[Hub] Agent online: device=%s addr=%s", a.DeviceID, a.RemoteAddr)
	if clipEnabled {
		_ = a.Send(SignalMessage{
			Type:     "clipboard_config",
			DeviceID: a.DeviceID,
			Payload:  json.RawMessage(`{"enabled":true}`),
		})
	}
}

func (h *Hub) UnregisterAgent(a *AgentConn) {
	h.mu.Lock()
	cur, ok := h.agents[a.DeviceID]
	if !ok || cur != a {
		h.mu.Unlock()
		return
	}
	delete(h.agents, a.DeviceID)
	log.Printf("[Hub] Agent offline: device=%s", a.DeviceID)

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
	var affectedExec []chan json.RawMessage
	for rid, ew := range h.execWaiters {
		if ew.DeviceID == a.DeviceID {
			affectedExec = append(affectedExec, ew.Ch)
			delete(h.execWaiters, rid)
		}
	}
	var affectedRPC []chan json.RawMessage
	for rid, rw := range h.rpcWaiters {
		if rw.DeviceID == a.DeviceID {
			affectedRPC = append(affectedRPC, rw.Ch)
			delete(h.rpcWaiters, rid)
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
	for _, ch := range affectedExec {
		close(ch)
	}
	for _, ch := range affectedRPC {
		close(ch)
	}
}

func (h *Hub) IsAgentOnline(deviceID string) bool {
	h.mu.RLock()
	_, ok := h.agents[deviceID]
	h.mu.RUnlock()
	return ok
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

func (h *Hub) ForwardToClient(agentDeviceID, sessionID string, msg SignalMessage) {
	h.mu.RLock()
	cl := h.sessions[sessionID]
	h.mu.RUnlock()
	if cl == nil || cl.DeviceID != agentDeviceID {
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
	h.httpWaiters[reqID] = &httpProxyWaiter{DeviceID: deviceID, Ch: ch}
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

func (h *Hub) HandleHTTPProxyResp(agentDeviceID, reqID string, payload json.RawMessage) {
	h.mu.RLock()
	w := h.httpWaiters[reqID]
	h.mu.RUnlock()
	if w == nil || w.DeviceID != agentDeviceID {
		return
	}
	select {
	case w.Ch <- payload:
	default:
	}
}

// ExecOnAgent dispatches an exec_cmd request to an online Agent and awaits its exec_result payload.
func (h *Hub) ExecOnAgent(ctx context.Context, deviceID, ownerID string, payload json.RawMessage) (json.RawMessage, error) {
	h.mu.RLock()
	agent := h.agents[deviceID]
	h.mu.RUnlock()
	if agent == nil {
		return nil, errors.New("device offline")
	}
	if ownerID != "" && agent.OwnerID != "" && agent.OwnerID != ownerID {
		return nil, errors.New("forbidden: device owner mismatch")
	}

	reqID := randomID("exec_")
	ch := make(chan json.RawMessage, 1)
	h.mu.Lock()
	h.execWaiters[reqID] = &execWaiter{DeviceID: deviceID, Ch: ch}
	h.mu.Unlock()
	defer func() {
		h.mu.Lock()
		delete(h.execWaiters, reqID)
		h.mu.Unlock()
	}()

	if err := agent.Send(SignalMessage{
		Type:     "exec_cmd",
		DeviceID: deviceID,
		ReqID:    reqID,
		Payload:  payload,
	}); err != nil {
		return nil, err
	}

	select {
	case resp, ok := <-ch:
		if !ok {
			return nil, errors.New("agent disconnected")
		}
		return resp, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (h *Hub) HandleExecResult(agentDeviceID, reqID string, payload json.RawMessage) {
	h.mu.Lock()
	w := h.execWaiters[reqID]
	if w == nil || w.DeviceID != agentDeviceID {
		h.mu.Unlock()
		return
	}
	delete(h.execWaiters, reqID)
	h.mu.Unlock()
	select {
	case w.Ch <- payload:
	default:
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
	st := newSSHTCPConn(streamID, deviceID, nil, raw, func() {
		h.CloseSSHTCPStream(streamID, deviceID)
	})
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
	st := newSSHTCPConn(streamID, deviceID, conn, nil, func() {
		h.CloseSSHTCPStream(streamID, deviceID)
	})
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

func (h *Hub) HandleSSHTCPFromAgent(agentDeviceID string, msg SignalMessage) {
	h.mu.RLock()
	st := h.sshStreams[msg.ReqID]
	h.mu.RUnlock()
	if st == nil || st.DeviceID != agentDeviceID {
		return
	}
	if msg.Type == "ssh_tcp_close" {
		h.mu.Lock()
		if cur, ok := h.sshStreams[msg.ReqID]; ok && cur == st {
			delete(h.sshStreams, msg.ReqID)
		}
		h.mu.Unlock()
		_ = st.Close()
		return
	}
	var body struct {
		B64 string `json:"b64"`
	}
	if err := json.Unmarshal(msg.Payload, &body); err == nil && body.B64 != "" {
		if raw, err := base64.StdEncoding.DecodeString(body.B64); err == nil {
			if !st.Enqueue(raw) {
				// Slow consumer or already closed: tear down this stream without blocking Agent WS read loop
				_ = st.Close()
				go h.CloseSSHTCPStream(msg.ReqID, agentDeviceID)
			}
		}
	}
}

func (h *Hub) CloseSSHTCPStream(streamID, deviceID string) {
	h.mu.Lock()
	st, existed := h.sshStreams[streamID]
	if existed {
		delete(h.sshStreams, streamID)
	}
	agent := h.agents[deviceID]
	h.mu.Unlock()
	if st != nil {
		_ = st.Close()
	}
	if existed && agent != nil {
		_ = agent.Send(SignalMessage{
			Type:     "ssh_tcp_close",
			DeviceID: deviceID,
			ReqID:    streamID,
		})
	}
}

// RunJumpSSHDeploy delegates an SSH install task to an already-online LAN Agent.
func (h *Hub) RunJumpSSHDeploy(jumpDeviceID, ownerID string, req SSHDeployRequest, onLog func(string)) (bool, string) {
	h.mu.RLock()
	agent := h.agents[jumpDeviceID]
	h.mu.RUnlock()
	if agent == nil {
		return false, "所选内网跳板设备当前离线"
	}
	if ownerID != "" && agent.OwnerID != ownerID {
		return false, "无权使用该跳板设备"
	}

	reqID := randomID("jmp_")
	waiter := &JumpDeployWaiter{
		DeviceID: jumpDeviceID,
		OnLog:    onLog,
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

func (h *Hub) HandleJumpDeployMsg(agentDeviceID string, msg SignalMessage) {
	h.mu.RLock()
	w := h.jumpWaiters[msg.ReqID]
	h.mu.RUnlock()
	if w == nil || w.DeviceID != agentDeviceID {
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

// CallAgentRPC sends a generic request message to an online Agent and synchronously awaits a matching response.
func (h *Hub) CallAgentRPC(ctx context.Context, deviceID, reqType string, payload json.RawMessage) (json.RawMessage, error) {
	h.mu.RLock()
	agent := h.agents[deviceID]
	h.mu.RUnlock()
	if agent == nil {
		return nil, ErrDeviceOffline
	}

	reqID := randomID("rpc_")
	ch := make(chan json.RawMessage, 1)
	h.mu.Lock()
	h.rpcWaiters[reqID] = &rpcWaiter{DeviceID: deviceID, Ch: ch}
	h.mu.Unlock()
	defer func() {
		h.mu.Lock()
		delete(h.rpcWaiters, reqID)
		h.mu.Unlock()
	}()

	if err := agent.Send(SignalMessage{
		Type:     reqType,
		DeviceID: deviceID,
		ReqID:    reqID,
		Payload:  payload,
	}); err != nil {
		return nil, err
	}

	select {
	case resp, ok := <-ch:
		if !ok {
			return nil, ErrAgentDisconnected
		}
		return resp, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// DeliverRPCResult delivers an agent's RPC response payload to the waiting CallAgentRPC invocation.
func (h *Hub) DeliverRPCResult(reqID string, payload json.RawMessage) {
	if reqID == "" {
		return
	}
	h.mu.Lock()
	w, ok := h.rpcWaiters[reqID]
	if !ok {
		h.mu.Unlock()
		return
	}
	delete(h.rpcWaiters, reqID)
	h.mu.Unlock()

	if len(payload) == 0 {
		payload = json.RawMessage("null")
	}
	select {
	case w.Ch <- payload:
	default:
	}
}

func truncateUTF8(s string, maxBytes int) (string, bool) {
	if len(s) <= maxBytes {
		return s, false
	}
	n := maxBytes
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n], true
}

func sha256Hex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func agentDisplayNameLocked(a *AgentConn) string {
	if a.Name != "" {
		return a.Name
	}
	if len(a.SysInfo) > 0 {
		var si struct {
			Name     string `json:"name"`
			Hostname string `json:"hostname"`
		}
		if json.Unmarshal(a.SysInfo, &si) == nil {
			if si.Name != "" {
				return si.Name
			}
			if si.Hostname != "" {
				return si.Hostname
			}
		}
	}
	return a.DeviceID
}

func (h *Hub) isClipboardEnabledLocked(ownerID, deviceID string) bool {
	if ownerID == "" || deviceID == "" {
		return false
	}
	cfg := h.clipboardConfigs[ownerID]
	if cfg == nil || !cfg.Enabled {
		return false
	}
	if len(cfg.DeviceIDs) == 0 {
		return true
	}
	return cfg.DeviceIDs[deviceID]
}

func (h *Hub) appendClipboardHistoryLocked(ownerID string, text, hash, fromDeviceID, fromDeviceName string, ts int64) ClipboardEntry {
	preview, truncated := truncateUTF8(text, maxClipboardHistoryEntryBytes)
	entry := ClipboardEntry{
		ID:             randomID("clp_"),
		Text:           preview,
		Hash:           hash,
		FromDeviceID:   fromDeviceID,
		FromDeviceName: fromDeviceName,
		Ts:             ts,
		Truncated:      truncated,
	}
	cur := h.clipboardHistory[ownerID]
	next := make([]ClipboardEntry, 0, minInt(len(cur)+1, maxClipboardHistoryPerOwner))
	next = append(next, entry)
	for i := 0; i < len(cur) && len(next) < maxClipboardHistoryPerOwner; i++ {
		next = append(next, cur[i])
	}
	h.clipboardHistory[ownerID] = next
	return entry
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}

// SetClipboardConfig updates an owner's cross-device clipboard sync setting and pushes clipboard_config to all online agents of that owner.
func (h *Hub) SetClipboardConfig(ownerID string, enabled bool, deviceIDs []string) int {
	devSet := make(map[string]bool, len(deviceIDs))
	for _, id := range deviceIDs {
		if id != "" {
			devSet[id] = true
		}
	}

	type target struct {
		agent   *AgentConn
		enabled bool
	}

	h.mu.Lock()
	h.clipboardConfigs[ownerID] = &ClipboardOwnerConfig{
		Enabled:   enabled,
		DeviceIDs: devSet,
	}
	var targets []target
	for _, a := range h.agents {
		if a.OwnerID != ownerID {
			continue
		}
		targets = append(targets, target{
			agent:   a,
			enabled: h.isClipboardEnabledLocked(ownerID, a.DeviceID),
		})
	}
	h.mu.Unlock()

	notified := 0
	for _, t := range targets {
		payload, _ := json.Marshal(map[string]bool{"enabled": t.enabled})
		if err := t.agent.Send(SignalMessage{
			Type:     "clipboard_config",
			DeviceID: t.agent.DeviceID,
			Payload:  payload,
		}); err == nil {
			notified++
		}
	}
	return notified
}

// GetClipboardHistory returns recent clipboard entries (newest first) and current sync config for an owner.
func (h *Hub) GetClipboardHistory(ownerID string) ([]ClipboardEntry, bool, []string) {
	h.mu.RLock()
	defer h.mu.RUnlock()

	src := h.clipboardHistory[ownerID]
	items := make([]ClipboardEntry, len(src))
	copy(items, src)

	enabled := false
	devIDs := make([]string, 0)
	if cfg := h.clipboardConfigs[ownerID]; cfg != nil {
		enabled = cfg.Enabled
		for id := range cfg.DeviceIDs {
			devIDs = append(devIDs, id)
		}
		sort.Strings(devIDs)
	}
	return items, enabled, devIDs
}

// HandleAgentClipboardPush processes a clipboard_push message from an agent, stores preview in RAM history,
// and broadcasts clipboard_sync to all other enabled online agents of the same owner.
func (h *Hub) HandleAgentClipboardPush(deviceID string, payload json.RawMessage) {
	var body struct {
		Text string `json:"text"`
		Hash string `json:"hash"`
		Ts   int64  `json:"ts"`
	}
	if err := json.Unmarshal(payload, &body); err != nil || body.Text == "" {
		return
	}
	text, _ := truncateUTF8(body.Text, maxClipboardPushBytes)
	hash := body.Hash
	if hash == "" {
		hash = sha256Hex(text)
	}
	ts := body.Ts
	if ts <= 0 {
		ts = time.Now().UnixMilli()
	}

	h.mu.Lock()
	srcAgent := h.agents[deviceID]
	if srcAgent == nil || srcAgent.OwnerID == "" || !h.isClipboardEnabledLocked(srcAgent.OwnerID, deviceID) {
		h.mu.Unlock()
		return
	}
	ownerID := srcAgent.OwnerID
	fromName := agentDisplayNameLocked(srcAgent)
	h.appendClipboardHistoryLocked(ownerID, text, hash, deviceID, fromName, ts)

	var targets []*AgentConn
	for _, a := range h.agents {
		if a.OwnerID != ownerID || a.DeviceID == deviceID {
			continue
		}
		if h.isClipboardEnabledLocked(ownerID, a.DeviceID) {
			targets = append(targets, a)
		}
	}
	h.mu.Unlock()

	if len(targets) == 0 {
		return
	}
	outPayload, _ := json.Marshal(map[string]interface{}{
		"text":             text,
		"hash":             hash,
		"from_device_id":   deviceID,
		"from_device_name": fromName,
		"ts":               ts,
	})
	for _, a := range targets {
		_ = a.Send(SignalMessage{
			Type:     "clipboard_sync",
			DeviceID: a.DeviceID,
			Payload:  outPayload,
		})
	}
}

// PushClipboardFromWeb pushes clipboard text from browser directly to enabled (or specified) online agents of an owner.
func (h *Hub) PushClipboardFromWeb(ownerID, text, hash, fromName string, deviceIDs []string) ([]string, ClipboardEntry) {
	text, _ = truncateUTF8(text, maxClipboardPushBytes)
	if hash == "" {
		hash = sha256Hex(text)
	}
	if fromName == "" {
		fromName = "Web Console"
	}
	ts := time.Now().UnixMilli()

	filterID := make(map[string]bool, len(deviceIDs))
	for _, id := range deviceIDs {
		if id != "" {
			filterID[id] = true
		}
	}

	h.mu.Lock()
	entry := h.appendClipboardHistoryLocked(ownerID, text, hash, "web", fromName, ts)
	var targets []*AgentConn
	for _, a := range h.agents {
		if a.OwnerID != ownerID {
			continue
		}
		if len(filterID) > 0 {
			if !filterID[a.DeviceID] {
				continue
			}
		} else if !h.isClipboardEnabledLocked(ownerID, a.DeviceID) {
			continue
		}
		targets = append(targets, a)
	}
	h.mu.Unlock()

	outPayload, _ := json.Marshal(map[string]interface{}{
		"text":             text,
		"hash":             hash,
		"from_device_id":   "web",
		"from_device_name": fromName,
		"ts":               ts,
	})
	pushed := make([]string, 0, len(targets))
	for _, a := range targets {
		if err := a.Send(SignalMessage{
			Type:     "clipboard_sync",
			DeviceID: a.DeviceID,
			Payload:  outPayload,
		}); err == nil {
			pushed = append(pushed, a.DeviceID)
		}
	}
	return pushed, entry
}
