package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
)

type mockFileDC struct {
	mu       sync.Mutex
	state    webrtc.DataChannelState
	buffered uint64
	texts    []string
	binaries [][]byte
	notifyCh chan struct{}
}

func newMockFileDC() *mockFileDC {
	return &mockFileDC{
		state:    webrtc.DataChannelStateOpen,
		notifyCh: make(chan struct{}, 256),
	}
}

func (m *mockFileDC) SendText(s string) error {
	m.mu.Lock()
	m.texts = append(m.texts, s)
	m.mu.Unlock()
	select {
	case m.notifyCh <- struct{}{}:
	default:
	}
	return nil
}

func (m *mockFileDC) Send(data []byte) error {
	cp := append([]byte(nil), data...)
	m.mu.Lock()
	m.binaries = append(m.binaries, cp)
	m.mu.Unlock()
	select {
	case m.notifyCh <- struct{}{}:
	default:
	}
	return nil
}

func (m *mockFileDC) BufferedAmount() uint64 {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.buffered
}

func (m *mockFileDC) ReadyState() webrtc.DataChannelState {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.state
}

func (m *mockFileDC) lastTextJSON(t *testing.T) map[string]interface{} {
	t.Helper()
	m.mu.Lock()
	defer m.mu.Unlock()
	if len(m.texts) == 0 {
		t.Fatalf("expected text response, got none")
	}
	var out map[string]interface{}
	if err := json.Unmarshal([]byte(m.texts[len(m.texts)-1]), &out); err != nil {
		t.Fatalf("invalid json response: %v", err)
	}
	return out
}

func (m *mockFileDC) waitForTextCount(t *testing.T, want int, timeout time.Duration) {
	t.Helper()
	deadline := time.After(timeout)
	for {
		m.mu.Lock()
		n := len(m.texts)
		m.mu.Unlock()
		if n >= want {
			return
		}
		select {
		case <-m.notifyCh:
		case <-deadline:
			t.Fatalf("timed out waiting for %d text messages (got %d)", want, n)
		}
	}
}

func TestFL01ChunkFraming(t *testing.T) {
	payload := bytes.Repeat([]byte("hello-cf-remote-"), 800) // 12800 bytes <= 14000
	frame, err := encodeFileChunk("req-42", payload)
	if err != nil {
		t.Fatalf("encodeFileChunk failed: %v", err)
	}
	if string(frame[0:4]) != "FL01" {
		t.Fatalf("bad magic: %q", string(frame[0:4]))
	}
	reqID, decoded, ok := decodeFileChunk(frame)
	if !ok {
		t.Fatalf("decodeFileChunk returned ok=false")
	}
	if reqID != "req-42" {
		t.Fatalf("expected reqID req-42, got %q", reqID)
	}
	if !bytes.Equal(decoded, payload) {
		t.Fatalf("decoded payload mismatch: got %d bytes, want %d", len(decoded), len(payload))
	}

	if _, err := encodeFileChunk("", []byte("x")); err == nil {
		t.Fatalf("expected error on empty reqID")
	}
	if _, err := encodeFileChunk("req", make([]byte, fileMaxChunkPayload+1)); err == nil {
		t.Fatalf("expected error on oversized payload")
	}
	if _, _, ok := decodeFileChunk([]byte("BAD!")); ok {
		t.Fatalf("expected decode failure on bad magic")
	}
	if _, _, ok := decodeFileChunk([]byte("FL01\x05abc")); ok {
		t.Fatalf("expected decode failure on truncated reqID")
	}
}

func TestSanitizeUploadFilename(t *testing.T) {
	validCases := map[string]string{
		"report.pdf":          "report.pdf",
		"../../etc/passwd":    "passwd",
		`C:\Users\me\a.txt`:   "a.txt",
		"  hello world.zip  ": "hello world.zip",
	}
	for in, want := range validCases {
		got, err := sanitizeUploadFilename(in)
		if err != nil || got != want {
			t.Errorf("sanitizeUploadFilename(%q) = (%q, %v), want (%q, nil)", in, got, err, want)
		}
	}

	invalidCases := []string{"", "   ", ".", "..", "/", `\`, "dir/", "bad\x00name.txt"}
	for _, in := range invalidCases {
		if got, err := sanitizeUploadFilename(in); err == nil {
			t.Errorf("sanitizeUploadFilename(%q) = %q, expected error", in, got)
		}
	}
}

func TestProtectedDeletePaths(t *testing.T) {
	home, err := os.UserHomeDir()
	if err != nil {
		t.Fatalf("UserHomeDir: %v", err)
	}
	protected := []string{"", "/", `C:\`, "C:", "D:/", ".", "..", home}
	for _, p := range protected {
		if !isProtectedDeletePath(p) {
			t.Errorf("expected %q to be protected from deletion", p)
		}
	}

	tmp := t.TempDir()
	child := filepath.Join(tmp, "deleteme.txt")
	if isProtectedDeletePath(child) {
		t.Errorf("expected %q to be deletable", child)
	}
}

func TestFilesListMkdirDeleteRoundTrip(t *testing.T) {
	tmp := t.TempDir()
	dc := newMockFileDC()
	fs := NewFileSession(dc)
	defer fs.Close()

	// 1. mkdir
	subDir := filepath.Join(tmp, "alpha-dir")
	req, _ := json.Marshal(fileControlReq{Op: "mkdir", ReqID: "m1", Path: subDir})
	fs.HandleMessage(true, req)
	res := dc.lastTextJSON(t)
	if res["op"] != "mkdir_res" || res["ok"] != true {
		t.Fatalf("mkdir failed: %+v", res)
	}

	// Create a file and another dir to verify sorting (dirs first, alphabetical)
	if err := os.WriteFile(filepath.Join(tmp, "a-file.txt"), []byte("12345"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(tmp, "beta-dir"), 0o755); err != nil {
		t.Fatal(err)
	}

	// 2. list
	req, _ = json.Marshal(fileControlReq{Op: "list", ReqID: "l1", Path: tmp})
	fs.HandleMessage(true, req)
	var listRes fileListRes
	dc.mu.Lock()
	rawList := dc.texts[len(dc.texts)-1]
	dc.mu.Unlock()
	if err := json.Unmarshal([]byte(rawList), &listRes); err != nil {
		t.Fatalf("unmarshal list_res: %v", err)
	}
	if listRes.Op != "list_res" || listRes.Error != "" {
		t.Fatalf("unexpected list_res: %+v", listRes)
	}
	if len(listRes.Entries) != 3 {
		t.Fatalf("expected 3 entries, got %d", len(listRes.Entries))
	}
	if listRes.Entries[0].Name != "alpha-dir" || !listRes.Entries[0].IsDir ||
		listRes.Entries[1].Name != "beta-dir" || !listRes.Entries[1].IsDir ||
		listRes.Entries[2].Name != "a-file.txt" || listRes.Entries[2].IsDir || listRes.Entries[2].Size != 5 {
		t.Fatalf("unexpected entry order or metadata: %+v", listRes.Entries)
	}

	// 3. delete protected root fails
	req, _ = json.Marshal(fileControlReq{Op: "delete", ReqID: "d0", Path: `C:\`})
	fs.HandleMessage(true, req)
	res = dc.lastTextJSON(t)
	if res["op"] != "delete_res" || res["ok"] != false {
		t.Fatalf("expected root delete to fail, got: %+v", res)
	}

	// 4. delete created subdir succeeds
	req, _ = json.Marshal(fileControlReq{Op: "delete", ReqID: "d1", Path: subDir})
	fs.HandleMessage(true, req)
	res = dc.lastTextJSON(t)
	if res["op"] != "delete_res" || res["ok"] != true {
		t.Fatalf("expected subdir delete to succeed, got: %+v", res)
	}
	if _, err := os.Stat(subDir); !os.IsNotExist(err) {
		t.Fatalf("subdir should have been removed")
	}
}

func TestFilesUploadDownloadRoundTripAndCleanup(t *testing.T) {
	tmp := t.TempDir()
	dc := newMockFileDC()
	fs := NewFileSession(dc)

	// Upload a multi-chunk file (~35 KB > 14000B chunk size)
	payload := bytes.Repeat([]byte("0123456789ABCDEF"), 2200) // 35,200 bytes
	startReq, _ := json.Marshal(fileControlReq{
		Op:    "ul_start",
		ReqID: "up-1",
		Dir:   tmp,
		Name:  "../nested/bundle.bin", // verifies basename sanitization
		Size:  int64(len(payload)),
	})
	fs.HandleMessage(true, startReq)

	for off := 0; off < len(payload); off += 12000 {
		end := off + 12000
		if end > len(payload) {
			end = len(payload)
		}
		frame, err := encodeFileChunk("up-1", payload[off:end])
		if err != nil {
			t.Fatal(err)
		}
		fs.HandleMessage(false, frame)
	}

	endReq, _ := json.Marshal(fileControlReq{Op: "ul_end", ReqID: "up-1"})
	fs.HandleMessage(true, endReq)

	res := dc.lastTextJSON(t)
	if res["op"] != "ul_done" || res["ok"] != true {
		t.Fatalf("upload failed: %+v", res)
	}
	uploadedPath := filepath.Join(tmp, "bundle.bin")
	if res["path"] != uploadedPath {
		t.Fatalf("expected path %q, got %v", uploadedPath, res["path"])
	}
	diskData, err := os.ReadFile(uploadedPath)
	if err != nil {
		t.Fatalf("read uploaded file: %v", err)
	}
	if !bytes.Equal(diskData, payload) {
		t.Fatalf("uploaded file content mismatch")
	}

	// Download the uploaded file back
	prevTexts := len(dc.texts)
	dlReq, _ := json.Marshal(fileControlReq{Op: "download", ReqID: "dl-1", Path: uploadedPath})
	fs.HandleMessage(true, dlReq)
	dc.waitForTextCount(t, prevTexts+2, 3*time.Second)

	dc.mu.Lock()
	dlStartRaw := dc.texts[prevTexts]
	dlEndRaw := dc.texts[prevTexts+1]
	binChunks := append([][]byte(nil), dc.binaries...)
	dc.mu.Unlock()

	var dlStart, dlEnd map[string]interface{}
	_ = json.Unmarshal([]byte(dlStartRaw), &dlStart)
	_ = json.Unmarshal([]byte(dlEndRaw), &dlEnd)
	if dlStart["op"] != "dl_start" || dlStart["name"] != "bundle.bin" || int(dlStart["size"].(float64)) != len(payload) {
		t.Fatalf("unexpected dl_start: %+v", dlStart)
	}
	if dlEnd["op"] != "dl_end" || dlEnd["ok"] != true {
		t.Fatalf("unexpected dl_end: %+v", dlEnd)
	}

	var reassembled bytes.Buffer
	for _, ch := range binChunks {
		id, part, ok := decodeFileChunk(ch)
		if !ok || id != "dl-1" {
			t.Fatalf("unexpected binary chunk: ok=%v id=%q", ok, id)
		}
		if len(part) > fileMaxChunkPayload {
			t.Fatalf("chunk exceeded max payload: %d", len(part))
		}
		reassembled.Write(part)
	}
	if !bytes.Equal(reassembled.Bytes(), payload) {
		t.Fatalf("downloaded payload mismatch: got %d bytes, want %d", reassembled.Len(), len(payload))
	}

	// Start an incomplete upload and verify Close() cleans up the .cfpart.* file
	partialReq, _ := json.Marshal(fileControlReq{
		Op:    "ul_start",
		ReqID: "partial-99",
		Dir:   tmp,
		Name:  "incomplete.dat",
		Size:  1024,
	})
	fs.HandleMessage(true, partialReq)
	matches, _ := filepath.Glob(filepath.Join(tmp, "incomplete.dat.cfpart.*"))
	if len(matches) != 1 {
		t.Fatalf("expected 1 temp part file before Close(), got %v", matches)
	}
	tmpPart := matches[0]
	// Re-sending same req_id should replace cleanly without leaving stale part files
	fs.HandleMessage(true, partialReq)
	matches2, _ := filepath.Glob(filepath.Join(tmp, "incomplete.dat.cfpart.*"))
	if len(matches2) != 1 {
		t.Fatalf("expected 1 temp part file after duplicate req_id, got %v", matches2)
	}
	tmpPart = matches2[0]
	fs.Close()
	if _, err := os.Stat(tmpPart); !os.IsNotExist(err) {
		t.Fatalf("expected temp part file %s to be deleted on Close()", tmpPart)
	}
}
