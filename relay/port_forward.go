package main

import (
	"fmt"
	"io"
	"log"
	"net"
	"sync"
	"sync/atomic"
)

type PortForwardRule struct {
	ID         string `json:"id"`
	DeviceID   string `json:"device_id"`
	Name       string `json:"name"`
	LocalHost  string `json:"local_host"`
	LocalPort  int    `json:"local_port"`
	RemotePort int    `json:"remote_port"`
	Enabled    bool   `json:"enabled"`
}

type PortForwardStatus struct {
	ID          string `json:"id"`
	DeviceID    string `json:"device_id"`
	RemotePort  int    `json:"remote_port"`
	LocalHost   string `json:"local_host"`
	LocalPort   int    `json:"local_port"`
	Listening   bool   `json:"listening"`
	ActiveConns int64  `json:"active_conns"`
	Error       string `json:"error,omitempty"`
}

type activeForward struct {
	rule        PortForwardRule
	ln          net.Listener
	activeConns int64
	lastErr     string
	stopCh      chan struct{}
}

type PortForwardManager struct {
	hub      *Hub
	mu       sync.Mutex
	forwards map[string]*activeForward // keyed by rule ID
}

func NewPortForwardManager(hub *Hub) *PortForwardManager {
	return &PortForwardManager{
		hub:      hub,
		forwards: make(map[string]*activeForward),
	}
}

func (m *PortForwardManager) SyncRules(rules []PortForwardRule) []PortForwardStatus {
	m.mu.Lock()
	defer m.mu.Unlock()

	want := make(map[string]PortForwardRule, len(rules))
	for _, r := range rules {
		if !r.Enabled || r.RemotePort <= 0 || r.LocalPort <= 0 || r.DeviceID == "" {
			continue
		}
		if r.LocalHost == "" {
			r.LocalHost = "127.0.0.1"
		}
		want[r.ID] = r
	}

	// Stop removed, disabled, or changed listeners
	for id, af := range m.forwards {
		nr, ok := want[id]
		if !ok || af.rule.RemotePort != nr.RemotePort || af.rule.DeviceID != nr.DeviceID ||
			af.rule.LocalHost != nr.LocalHost || af.rule.LocalPort != nr.LocalPort {
			m.stopLocked(id)
		}
	}

	// Start new listeners
	for id, r := range want {
		if existing, ok := m.forwards[id]; ok && existing.ln != nil {
			continue
		}
		af := &activeForward{
			rule:   r,
			stopCh: make(chan struct{}),
		}
		ln, err := net.Listen("tcp", fmt.Sprintf("0.0.0.0:%d", r.RemotePort))
		if err != nil {
			af.lastErr = err.Error()
			m.forwards[id] = af
			log.Printf("[FRP] Failed to bind :%d for %s (%s): %v", r.RemotePort, r.Name, r.DeviceID, err)
			continue
		}
		af.ln = ln
		m.forwards[id] = af
		log.Printf("[FRP] Listening 0.0.0.0:%d -> device=%s %s:%d (%s)", r.RemotePort, r.DeviceID, r.LocalHost, r.LocalPort, r.Name)
		go m.serveListener(af)
	}

	return m.statusLocked()
}

func (m *PortForwardManager) stopLocked(id string) {
	af, ok := m.forwards[id]
	if !ok {
		return
	}
	close(af.stopCh)
	if af.ln != nil {
		_ = af.ln.Close()
		log.Printf("[FRP] Stopped listener :%d (%s)", af.rule.RemotePort, af.rule.Name)
	}
	delete(m.forwards, id)
}

func (m *PortForwardManager) serveListener(af *activeForward) {
	for {
		conn, err := af.ln.Accept()
		if err != nil {
			select {
			case <-af.stopCh:
				return
			default:
				return
			}
		}
		go m.handleClientConn(af, conn)
	}
}

func (m *PortForwardManager) handleClientConn(af *activeForward, conn net.Conn) {
	atomic.AddInt64(&af.activeConns, 1)
	defer func() {
		atomic.AddInt64(&af.activeConns, -1)
		_ = conn.Close()
	}()

	st, err := m.hub.OpenRawTCPStream(af.rule.DeviceID, af.rule.LocalHost, af.rule.LocalPort, conn)
	if err != nil {
		return
	}
	defer m.hub.CloseSSHTCPStream(st.StreamID, af.rule.DeviceID)

	buf := make([]byte, 32*1024)
	for {
		n, rErr := conn.Read(buf)
		if n > 0 {
			if wErr := m.hub.SendSSHTCPToAgent(st.StreamID, af.rule.DeviceID, buf[:n]); wErr != nil {
				return
			}
		}
		if rErr != nil {
			if rErr != io.EOF {
				return
			}
			return
		}
	}
}

func (m *PortForwardManager) Status() []PortForwardStatus {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.statusLocked()
}

func (m *PortForwardManager) statusLocked() []PortForwardStatus {
	out := make([]PortForwardStatus, 0, len(m.forwards))
	for _, af := range m.forwards {
		out = append(out, PortForwardStatus{
			ID:          af.rule.ID,
			DeviceID:    af.rule.DeviceID,
			RemotePort:  af.rule.RemotePort,
			LocalHost:   af.rule.LocalHost,
			LocalPort:   af.rule.LocalPort,
			Listening:   af.ln != nil,
			ActiveConns: atomic.LoadInt64(&af.activeConns),
			Error:       af.lastErr,
		})
	}
	return out
}
