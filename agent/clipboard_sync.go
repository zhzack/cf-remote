package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"log"
	"sync"
	"time"
)

const (
	maxClipboardSyncBytes  = 256 * 1024
	clipboardPollInterval  = 1500 * time.Millisecond
	clipboardEchoGuardSpan = 2 * time.Second
)

type ClipboardConfigPayload struct {
	Enabled bool `json:"enabled"`
}

type ClipboardSyncPayload struct {
	Text           string `json:"text"`
	Hash           string `json:"hash,omitempty"`
	FromDeviceID   string `json:"from_device_id,omitempty"`
	FromDeviceName string `json:"from_device_name,omitempty"`
	TS             int64  `json:"ts,omitempty"`
}

type ClipboardPushPayload struct {
	Text string `json:"text"`
	Hash string `json:"hash"`
	TS   int64  `json:"ts"`
}

type ClipboardSyncManager struct {
	mu            sync.Mutex
	enabled       bool
	lastHash      string
	lastWriteTime time.Time
	sendSig       func(SignalMessage)
}

var globalClipboardSync = NewClipboardSyncManager()

func NewClipboardSyncManager() *ClipboardSyncManager {
	return &ClipboardSyncManager{}
}

func sha256HexString(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func (m *ClipboardSyncManager) SetEnabled(enabled bool) {
	m.mu.Lock()
	wasEnabled := m.enabled
	m.enabled = enabled
	m.mu.Unlock()

	if enabled && !wasEnabled {
		// Seed lastHash with current clipboard so toggling sync ON does not immediately
		// push stale pre-existing clipboard contents to peers.
		if text, err := GetClipboardText(); err == nil && text != "" && len(text) <= maxClipboardSyncBytes {
			h := sha256HexString(text)
			m.mu.Lock()
			if m.lastHash == "" {
				m.lastHash = h
			}
			m.mu.Unlock()
		}
		log.Printf("[ClipboardSync] Enabled")
	} else if !enabled && wasEnabled {
		log.Printf("[ClipboardSync] Disabled")
	}
}

func (m *ClipboardSyncManager) IsEnabled() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.enabled
}

func (m *ClipboardSyncManager) ApplyRemote(text, hash, fromDeviceID, fromDeviceName string) {
	if text == "" || len(text) > maxClipboardSyncBytes {
		return
	}
	actualHash := hash
	if actualHash == "" {
		actualHash = sha256HexString(text)
	}

	// Record hash & write timestamp BEFORE touching the OS clipboard so the poller
	// can never bounce remote text back to the relay.
	m.mu.Lock()
	m.lastHash = actualHash
	m.lastWriteTime = time.Now()
	m.mu.Unlock()

	SetClipboardText(text)

	// Re-read OS-normalized text (e.g. CRLF normalization on Windows) to keep lastHash exact.
	if readBack, err := GetClipboardText(); err == nil && readBack != "" && len(readBack) <= maxClipboardSyncBytes {
		rbHash := sha256HexString(readBack)
		m.mu.Lock()
		m.lastHash = rbHash
		m.lastWriteTime = time.Now()
		m.mu.Unlock()
	}
	log.Printf("[ClipboardSync] Applied remote clipboard (%d bytes) from %s (%s)", len(text), fromDeviceName, fromDeviceID)
}

// StartPoller binds the active relay sender and polls local clipboard changes every 1.5s
// until stopCh is closed (e.g., when the relay connection closes).
func (m *ClipboardSyncManager) StartPoller(sendSig func(SignalMessage), stopCh <-chan struct{}) {
	m.mu.Lock()
	m.sendSig = sendSig
	m.mu.Unlock()

	go func() {
		ticker := time.NewTicker(clipboardPollInterval)
		defer ticker.Stop()
		for {
			select {
			case <-stopCh:
				m.mu.Lock()
				m.sendSig = nil
				m.mu.Unlock()
				return
			case <-ticker.C:
				m.pollOnce()
			}
		}
	}()
}

func (m *ClipboardSyncManager) pollOnce() {
	m.mu.Lock()
	enabled := m.enabled
	send := m.sendSig
	lastWrite := m.lastWriteTime
	m.mu.Unlock()

	if !enabled || send == nil {
		return
	}
	if !lastWrite.IsZero() && time.Since(lastWrite) < clipboardEchoGuardSpan {
		return
	}

	text, err := GetClipboardText()
	if err != nil || text == "" || len(text) > maxClipboardSyncBytes {
		return
	}

	h := sha256HexString(text)

	m.mu.Lock()
	if !m.enabled || m.sendSig == nil {
		m.mu.Unlock()
		return
	}
	if !m.lastWriteTime.IsZero() && time.Since(m.lastWriteTime) < clipboardEchoGuardSpan {
		m.mu.Unlock()
		return
	}
	if h == m.lastHash {
		m.mu.Unlock()
		return
	}
	m.lastHash = h
	send = m.sendSig
	m.mu.Unlock()

	send(SignalMessage{
		Type: "clipboard_push",
		Payload: mustJSON(ClipboardPushPayload{
			Text: text,
			Hash: h,
			TS:   time.Now().UnixMilli(),
		}),
	})
}

func HandleClipboardConfig(rawPayload json.RawMessage) {
	var req ClipboardConfigPayload
	if err := json.Unmarshal(rawPayload, &req); err != nil {
		return
	}
	globalClipboardSync.SetEnabled(req.Enabled)
}

func HandleClipboardSync(rawPayload json.RawMessage) {
	var req ClipboardSyncPayload
	if err := json.Unmarshal(rawPayload, &req); err != nil {
		return
	}
	go globalClipboardSync.ApplyRemote(req.Text, req.Hash, req.FromDeviceID, req.FromDeviceName)
}
