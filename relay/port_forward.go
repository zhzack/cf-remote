package main

import (
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"
)

const (
	pfMinPort            = 1024
	pfMaxPort            = 65535
	pfMaxConnsPerRule    = 256
	pfDefaultStateFile   = "/opt/remote-relay/port_forwards.json"
)

var pfReservedPorts = map[int]bool{
	3478:  true,
	7000:  true,
	8001:  true,
	8790:  true,
	17500: true,
}

func isAllowedRemotePort(port int) bool {
	if port < pfMinPort || port > pfMaxPort {
		return false
	}
	return !pfReservedPorts[port]
}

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
	sem         chan struct{}
}

type PortForwardManager struct {
	hub       *Hub
	StateFile string
	mu        sync.Mutex
	forwards  map[string]*activeForward // keyed by rule ID
}

func NewPortForwardManager(hub *Hub, stateFile string) *PortForwardManager {
	if stateFile == "" {
		stateFile = envOrDefault("PORT_FORWARDS_FILE", pfDefaultStateFile)
	}
	m := &PortForwardManager{
		hub:       hub,
		StateFile: stateFile,
		forwards:  make(map[string]*activeForward),
	}
	m.loadSavedRules()
	return m
}

func (m *PortForwardManager) loadSavedRules() {
	if m.StateFile == "" {
		return
	}
	b, err := os.ReadFile(m.StateFile)
	if err != nil {
		if !os.IsNotExist(err) {
			log.Printf("[FRP] Failed to read saved rules from %s: %v", m.StateFile, err)
		}
		return
	}
	var rules []PortForwardRule
	if err := json.Unmarshal(b, &rules); err != nil {
		log.Printf("[FRP] Failed to parse saved rules from %s: %v", m.StateFile, err)
		return
	}
	if len(rules) > 0 {
		log.Printf("[FRP] Reloading %d saved port-forward rules from %s", len(rules), m.StateFile)
		m.mu.Lock()
		m.applyRulesLocked(rules)
		m.mu.Unlock()
	}
}

func (m *PortForwardManager) persistRulesLocked(rules []PortForwardRule) {
	if m.StateFile == "" {
		return
	}
	if err := os.MkdirAll(filepath.Dir(m.StateFile), 0o755); err != nil {
		log.Printf("[FRP] Failed to create state dir for %s: %v", m.StateFile, err)
		return
	}
	data, err := json.MarshalIndent(rules, "", "  ")
	if err != nil {
		log.Printf("[FRP] Failed to marshal rules: %v", err)
		return
	}
	tmpPath := m.StateFile + ".tmp"
	if err := os.WriteFile(tmpPath, data, 0o600); err != nil {
		log.Printf("[FRP] Failed to write temp state file %s: %v", tmpPath, err)
		return
	}
	if err := os.Rename(tmpPath, m.StateFile); err != nil {
		_ = os.Remove(tmpPath)
		log.Printf("[FRP] Failed to atomically save %s: %v", m.StateFile, err)
	}
}

func (m *PortForwardManager) SyncRules(rules []PortForwardRule) []PortForwardStatus {
	m.mu.Lock()
	defer m.mu.Unlock()

	m.persistRulesLocked(rules)
	m.applyRulesLocked(rules)
	return m.statusLocked()
}

func (m *PortForwardManager) applyRulesLocked(rules []PortForwardRule) {
	want := make(map[string]PortForwardRule, len(rules))
	for _, r := range rules {
		if !r.Enabled || r.ID == "" || r.DeviceID == "" || r.LocalPort <= 0 || r.LocalPort > 65535 || r.RemotePort <= 0 {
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

	// Start new listeners (or recreate failed ones)
	for id, r := range want {
		if existing, ok := m.forwards[id]; ok {
			if existing.ln != nil {
				continue
			}
			// Recreate previously failed listener cleanly
			m.stopLocked(id)
		}
		af := &activeForward{
			rule:   r,
			stopCh: make(chan struct{}),
			sem:    make(chan struct{}, pfMaxConnsPerRule),
		}
		if !isAllowedRemotePort(r.RemotePort) {
			af.lastErr = fmt.Sprintf("remote port %d is reserved or outside allowed range (%d-%d)", r.RemotePort, pfMinPort, pfMaxPort)
			m.forwards[id] = af
			log.Printf("[FRP] Rejected rule %s (%s): %s", r.Name, r.DeviceID, af.lastErr)
			continue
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
}

func (m *PortForwardManager) stopLocked(id string) {
	af, ok := m.forwards[id]
	if !ok {
		return
	}
	close(af.stopCh)
	if af.ln != nil {
		_ = af.ln.Close()
		af.ln = nil
		log.Printf("[FRP] Stopped listener :%d (%s)", af.rule.RemotePort, af.rule.Name)
	}
	delete(m.forwards, id)
}

func (m *PortForwardManager) serveListener(af *activeForward) {
	backoff := 2 * time.Second
	for {
		m.mu.Lock()
		ln := af.ln
		m.mu.Unlock()

		if ln != nil {
			conn, err := ln.Accept()
			if err == nil {
				backoff = 2 * time.Second
				select {
				case af.sem <- struct{}{}:
					go m.handleClientConn(af, conn)
				default:
					_ = conn.Close()
				}
				continue
			}

			// Check if stopped intentionally
			select {
			case <-af.stopCh:
				return
			default:
			}

			// Unexpected Accept error: close, mark not listening, and attempt self-heal with backoff
			_ = ln.Close()
			m.mu.Lock()
			if af.ln == ln {
				af.ln = nil
				af.lastErr = err.Error()
			}
			m.mu.Unlock()
			log.Printf("[FRP] Listener :%d (%s) accept error: %v; will retry bind in %s", af.rule.RemotePort, af.rule.Name, err, backoff)
		}

		// Wait with backoff before retrying bind
		select {
		case <-af.stopCh:
			return
		case <-time.After(backoff):
		}
		if backoff < 30*time.Second {
			backoff *= 2
			if backoff > 30*time.Second {
				backoff = 30 * time.Second
			}
		}

		newLn, bindErr := net.Listen("tcp", fmt.Sprintf("0.0.0.0:%d", af.rule.RemotePort))
		if bindErr != nil {
			m.mu.Lock()
			af.lastErr = bindErr.Error()
			m.mu.Unlock()
			log.Printf("[FRP] Rebind :%d (%s) failed: %v", af.rule.RemotePort, af.rule.Name, bindErr)
			continue
		}

		m.mu.Lock()
		select {
		case <-af.stopCh:
			m.mu.Unlock()
			_ = newLn.Close()
			return
		default:
			if cur := m.forwards[af.rule.ID]; cur != af {
				m.mu.Unlock()
				_ = newLn.Close()
				return
			}
			af.ln = newLn
			af.lastErr = ""
			m.mu.Unlock()
			log.Printf("[FRP] Rebound listener 0.0.0.0:%d (%s)", af.rule.RemotePort, af.rule.Name)
		}
	}
}

func (m *PortForwardManager) handleClientConn(af *activeForward, conn net.Conn) {
	atomic.AddInt64(&af.activeConns, 1)
	defer func() {
		<-af.sem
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
