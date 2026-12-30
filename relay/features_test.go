package main

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func signTestToken(t *testing.T, claims interface{}, secret string) string {
	t.Helper()
	raw, err := json.Marshal(claims)
	if err != nil {
		t.Fatalf("marshal claims: %v", err)
	}
	payloadB64 := base64.RawURLEncoding.EncodeToString(raw)
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(payloadB64))
	sigB64 := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	return payloadB64 + "." + sigB64
}

// newTestWSAgent spins up a local httptest WS server and returns the server-side AgentConn and the client-side websocket.Conn (representing the Agent).
func newTestWSAgent(t *testing.T, hub *Hub, deviceID, ownerID, name string) (*AgentConn, *websocket.Conn, func()) {
	t.Helper()
	agentCh := make(chan *AgentConn, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			t.Errorf("upgrade: %v", err)
			return
		}
		a := &AgentConn{
			DeviceID:    deviceID,
			OwnerID:     ownerID,
			Name:        name,
			Conn:        c,
			ConnectedAt: time.Now().UnixMilli(),
			LastSeen:    time.Now().UnixMilli(),
		}
		hub.RegisterAgent(a)
		agentCh <- a
	}))

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	clientConn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		srv.Close()
		t.Fatalf("dial ws: %v", err)
	}
	agent := <-agentCh
	cleanup := func() {
		hub.UnregisterAgent(agent)
		_ = clientConn.Close()
		_ = agent.Conn.Close()
		srv.Close()
	}
	return agent, clientConn, cleanup
}

func TestCallAgentRPC(t *testing.T) {
	hub := NewHub()

	// Offline device -> ErrDeviceOffline
	if _, err := hub.CallAgentRPC(context.Background(), "dev-missing", "wol_req", nil); !errors.Is(err, ErrDeviceOffline) {
		t.Fatalf("expected ErrDeviceOffline, got %v", err)
	}

	_, agentPeer, cleanup := newTestWSAgent(t, hub, "dev-1", "owner-1", "Workstation")
	defer cleanup()

	// Simulated agent loop replying to wol_req
	go func() {
		var msg SignalMessage
		if err := agentPeer.ReadJSON(&msg); err != nil {
			return
		}
		if msg.Type == "wol_req" && msg.ReqID != "" {
			hub.DeliverRPCResult(msg.ReqID, json.RawMessage(`{"sent":true}`))
		}
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	res, err := hub.CallAgentRPC(ctx, "dev-1", "wol_req", json.RawMessage(`{"mac":"AA:BB:CC:DD:EE:FF"}`))
	if err != nil {
		t.Fatalf("CallAgentRPC failed: %v", err)
	}
	if string(res) != `{"sent":true}` {
		t.Fatalf("unexpected result: %s", string(res))
	}

	// Timeout case
	tCtx, tCancel := context.WithTimeout(context.Background(), 60*time.Millisecond)
	defer tCancel()
	if _, err := hub.CallAgentRPC(tCtx, "dev-1", "power_req", json.RawMessage(`{}`)); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected DeadlineExceeded, got %v", err)
	}

	// Disconnect during pending RPC -> ErrAgentDisconnected
	agent2, _, cleanup2 := newTestWSAgent(t, hub, "dev-2", "owner-1", "Laptop")
	defer cleanup2()
	errCh := make(chan error, 1)
	go func() {
		_, err := hub.CallAgentRPC(context.Background(), "dev-2", "snapshot_req", nil)
		errCh <- err
	}()
	time.Sleep(40 * time.Millisecond)
	hub.UnregisterAgent(agent2)
	select {
	case err := <-errCh:
		if !errors.Is(err, ErrAgentDisconnected) {
			t.Fatalf("expected ErrAgentDisconnected, got %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("RPC waiter was not unblocked on UnregisterAgent")
	}
}

func TestClipboardSync(t *testing.T) {
	hub := NewHub()

	// Enable clipboard sync for owner-1 across all devices before dev-a connects
	hub.SetClipboardConfig("owner-1", true, nil)

	_, peerA, cleanupA := newTestWSAgent(t, hub, "dev-a", "owner-1", "MacBook")
	defer cleanupA()
	_, peerB, cleanupB := newTestWSAgent(t, hub, "dev-b", "owner-1", "Desktop")
	defer cleanupB()
	_, peerOther, cleanupOther := newTestWSAgent(t, hub, "dev-c", "owner-2", "Other")
	defer cleanupOther()

	// Both dev-a and dev-b should automatically receive clipboard_config enabled=true on RegisterAgent
	for _, tc := range []struct {
		name string
		conn *websocket.Conn
	}{
		{"dev-a", peerA},
		{"dev-b", peerB},
	} {
		_ = tc.conn.SetReadDeadline(time.Now().Add(2 * time.Second))
		var cfgMsg SignalMessage
		if err := tc.conn.ReadJSON(&cfgMsg); err != nil {
			t.Fatalf("%s did not receive clipboard_config: %v", tc.name, err)
		}
		if cfgMsg.Type != "clipboard_config" {
			t.Fatalf("%s expected clipboard_config, got %s", tc.name, cfgMsg.Type)
		}
	}

	// Agent A pushes clipboard text -> Agent B receives clipboard_sync; Agent A and Other owner do not.
	hub.HandleAgentClipboardPush("dev-a", json.RawMessage(`{"text":"hello sync","hash":"h1","ts":1700000001000}`))

	_ = peerB.SetReadDeadline(time.Now().Add(2 * time.Second))
	var syncMsg SignalMessage
	if err := peerB.ReadJSON(&syncMsg); err != nil {
		t.Fatalf("dev-b did not receive clipboard_sync: %v", err)
	}
	if syncMsg.Type != "clipboard_sync" {
		t.Fatalf("expected clipboard_sync, got %s", syncMsg.Type)
	}
	var payload struct {
		Text           string `json:"text"`
		Hash           string `json:"hash"`
		FromDeviceID   string `json:"from_device_id"`
		FromDeviceName string `json:"from_device_name"`
	}
	if err := json.Unmarshal(syncMsg.Payload, &payload); err != nil {
		t.Fatalf("unmarshal payload: %v", err)
	}
	if payload.Text != "hello sync" || payload.FromDeviceID != "dev-a" || payload.FromDeviceName != "MacBook" {
		t.Fatalf("unexpected sync payload: %+v", payload)
	}

	// Ensure peerOther receives nothing
	_ = peerOther.SetReadDeadline(time.Now().Add(80 * time.Millisecond))
	var ignored SignalMessage
	if err := peerOther.ReadJSON(&ignored); err == nil {
		t.Fatalf("owner-2 should not receive owner-1 clipboard_sync, got %+v", ignored)
	}

	// Push from Web -> both dev-a and dev-b receive
	pushed, entry := hub.PushClipboardFromWeb("owner-1", "from browser", "", "Chrome", nil)
	if len(pushed) != 2 || entry.FromDeviceID != "web" {
		t.Fatalf("expected 2 pushed devices, got %v (entry=%+v)", pushed, entry)
	}

	// History check: newest first, max 30 entries, preview <= 64KB
	bigText := strings.Repeat("A", 100*1024)
	hub.PushClipboardFromWeb("owner-1", bigText, "", "Chrome", []string{"dev-a"})
	items, enabled, _ := hub.GetClipboardHistory("owner-1")
	if !enabled || len(items) != 3 {
		t.Fatalf("expected enabled=true and 3 items, got enabled=%v len=%d", enabled, len(items))
	}
	if len(items[0].Text) != maxClipboardHistoryEntryBytes || !items[0].Truncated {
		t.Fatalf("expected 64KB truncated preview, got len=%d truncated=%v", len(items[0].Text), items[0].Truncated)
	}
	for i := 0; i < 40; i++ {
		hub.PushClipboardFromWeb("owner-1", "item", "", "Web", []string{"dev-a"})
	}
	items, _, _ = hub.GetClipboardHistory("owner-1")
	if len(items) != maxClipboardHistoryPerOwner {
		t.Fatalf("expected history capped at %d, got %d", maxClipboardHistoryPerOwner, len(items))
	}
}

func TestSyncTransferBridge(t *testing.T) {
	const secret = "test_relay_secret_123"
	hub := NewHub()

	_, dstPeer, cleanup := newTestWSAgent(t, hub, "dst-1", "owner-1", "NAS")
	defer cleanup()

	var mu sync.Mutex
	var received bytes.Buffer
	var chunkCount int
	var lastAction string
	var lastRel string
	var lastMtime int64

	// Simulated destination agent receiving sync_file_recv and replying sync_file_ack
	go func() {
		for {
			var msg SignalMessage
			if err := dstPeer.ReadJSON(&msg); err != nil {
				return
			}
			if msg.Type != "sync_file_recv" {
				continue
			}
			var p struct {
				SyncToken  string `json:"sync_token"`
				TransferID string `json:"transfer_id"`
				Rel        string `json:"rel"`
				Action     string `json:"action"`
				Mtime      int64  `json:"mtime"`
				Seq        int    `json:"seq"`
				EOF        bool   `json:"eof"`
				DataB64    string `json:"data_b64"`
			}
			_ = json.Unmarshal(msg.Payload, &p)
			mu.Lock()
			lastAction = p.Action
			lastRel = p.Rel
			lastMtime = p.Mtime
			chunkCount++
			if p.DataB64 != "" {
				raw, _ := base64.StdEncoding.DecodeString(p.DataB64)
				received.Write(raw)
			}
			mu.Unlock()
			hub.DeliverRPCResult(msg.ReqID, json.RawMessage(`{"ok":true}`))
		}
	}()

	token := signTestToken(t, SyncTransferToken{
		Kind:        "sync_transfer",
		SrcDeviceID: "src-1",
		DstDeviceID: "dst-1",
		Exp:         time.Now().Unix() + 300,
	}, secret)

	// 1. Multi-chunk 450 KB file (3 chunks: 192KB + 192KB + 66KB)
	srcData := bytes.Repeat([]byte("0123456789abcdef"), 28800) // 460,800 bytes
	req := httptest.NewRequest(http.MethodPost, "/sync-transfer", bytes.NewReader(srcData))
	req.Header.Set("X-Sync-Relay-Token", token)
	req.Header.Set("X-Dst-Device-Id", "dst-1")
	req.Header.Set("X-Sync-Token", "grant_xyz")
	req.Header.Set("X-Sync-Rel", base64.RawURLEncoding.EncodeToString([]byte("docs/hello.bin")))
	req.Header.Set("X-Sync-Action", "copy")
	req.Header.Set("X-Sync-Mtime", "1700000005000")

	rec := httptest.NewRecorder()
	handleSyncTransfer(rec, req, hub, secret)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var resp struct {
		OK    bool  `json:"ok"`
		Bytes int64 `json:"bytes"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &resp)
	if !resp.OK || resp.Bytes != int64(len(srcData)) {
		t.Fatalf("unexpected response: %+v", resp)
	}
	mu.Lock()
	if !bytes.Equal(received.Bytes(), srcData) {
		t.Fatalf("received data mismatch: got %d bytes, want %d", received.Len(), len(srcData))
	}
	if chunkCount != 3 || lastRel != "docs/hello.bin" || lastAction != "copy" || lastMtime != 1700000005000 {
		t.Fatalf("unexpected transfer metadata: chunks=%d rel=%q action=%q mtime=%d", chunkCount, lastRel, lastAction, lastMtime)
	}
	mu.Unlock()

	// 2. Delete action
	delReq := httptest.NewRequest(http.MethodPost, "/sync-transfer", nil)
	delReq.Header.Set("X-Sync-Relay-Token", token)
	delReq.Header.Set("X-Dst-Device-Id", "dst-1")
	delReq.Header.Set("X-Sync-Token", "grant_xyz")
	delReq.Header.Set("X-Sync-Rel", base64.RawURLEncoding.EncodeToString([]byte("docs/old.txt")))
	delReq.Header.Set("X-Sync-Action", "delete")
	delRec := httptest.NewRecorder()
	handleSyncTransfer(delRec, delReq, hub, secret)
	if delRec.Code != http.StatusOK {
		t.Fatalf("delete expected 200, got %d: %s", delRec.Code, delRec.Body.String())
	}
	mu.Lock()
	if lastAction != "delete" || lastRel != "docs/old.txt" {
		t.Fatalf("unexpected delete metadata: action=%q rel=%q", lastAction, lastRel)
	}
	mu.Unlock()

	// 3. Path traversal rejected
	badRelReq := httptest.NewRequest(http.MethodPost, "/sync-transfer", nil)
	badRelReq.Header.Set("X-Sync-Relay-Token", token)
	badRelReq.Header.Set("X-Dst-Device-Id", "dst-1")
	badRelReq.Header.Set("X-Sync-Token", "grant_xyz")
	badRelReq.Header.Set("X-Sync-Rel", base64.RawURLEncoding.EncodeToString([]byte("../escape.txt")))
	badRec := httptest.NewRecorder()
	handleSyncTransfer(badRec, badRelReq, hub, secret)
	if badRec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for path traversal, got %d", badRec.Code)
	}

	// 4. Mismatched dst device rejected
	badDstReq := httptest.NewRequest(http.MethodPost, "/sync-transfer", nil)
	badDstReq.Header.Set("X-Sync-Relay-Token", token)
	badDstReq.Header.Set("X-Dst-Device-Id", "dst-other")
	badDstRec := httptest.NewRecorder()
	handleSyncTransfer(badDstRec, badDstReq, hub, secret)
	if badDstRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for dst mismatch, got %d", badDstRec.Code)
	}
}

func TestReadOnlyViewModeForwardedUnchanged(t *testing.T) {
	hub := NewHub()
	_, agentPeer, cleanupA := newTestWSAgent(t, hub, "dev-view", "owner-1", "Host")
	defer cleanupA()

	// Create a dummy WS client pair
	clientCh := make(chan *websocket.Conn, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := upgrader.Upgrade(w, r, nil)
		if err == nil {
			clientCh <- c
		}
	}))
	defer srv.Close()
	clDial, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if err != nil {
		t.Fatalf("dial client: %v", err)
	}
	defer func() { _ = clDial.Close() }()
	clSrvConn := <-clientCh
	defer func() { _ = clSrvConn.Close() }()

	cl := &ClientConn{
		SessionID:   "sess-guest-1",
		DeviceID:    "dev-view",
		UserID:      "guest",
		Mode:        "view",
		Conn:        clSrvConn,
		ConnectedAt: time.Now().UnixMilli(),
	}
	if _, ok := hub.AttachClient(cl, nil); !ok {
		t.Fatal("AttachClient failed")
	}

	_ = agentPeer.SetReadDeadline(time.Now().Add(2 * time.Second))
	var startMsg SignalMessage
	if err := agentPeer.ReadJSON(&startMsg); err != nil {
		t.Fatalf("agent did not receive session_start: %v", err)
	}
	if startMsg.Type != "session_start" {
		t.Fatalf("expected session_start, got %s", startMsg.Type)
	}
	var payload struct {
		Mode string `json:"mode"`
	}
	if err := json.Unmarshal(startMsg.Payload, &payload); err != nil {
		t.Fatalf("unmarshal session_start payload: %v", err)
	}
	if payload.Mode != "view" {
		t.Fatalf("expected mode 'view' forwarded unchanged, got %q", payload.Mode)
	}
}
