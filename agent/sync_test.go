package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestScanSyncManifestAndExcludes(t *testing.T) {
	root := t.TempDir()

	writeFile := func(rel, content string) {
		t.Helper()
		full := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	writeFile("README.md", "hello sync")
	writeFile("src/main.go", "package main\n")
	writeFile(".git/config", "ignored")
	writeFile("node_modules/pkg/index.js", "ignored")
	writeFile(".DS_Store", "ignored")
	writeFile("Thumbs.db", "ignored")
	writeFile(".cf-sync-trash/20260101-000000/old.txt", "ignored")
	writeFile("logs/app.log", "log content")

	// Default excludes
	res := ScanSyncManifest(SyncManifestReq{
		Root:        root,
		ComputeHash: true,
	})
	if !res.OK {
		t.Fatalf("ScanSyncManifest failed: %s", res.Error)
	}
	if res.TotalFiles != 3 || res.Truncated {
		t.Fatalf("expected 3 files (truncated=false), got total=%d truncated=%v entries=%+v", res.TotalFiles, res.Truncated, res.Entries)
	}
	if res.Entries[0].Rel != "README.md" || res.Entries[1].Rel != "logs/app.log" || res.Entries[2].Rel != "src/main.go" {
		t.Fatalf("unexpected sorted entries: %+v", res.Entries)
	}
	if res.Entries[0].Hash != sha256HexString("hello sync") {
		t.Fatalf("hash mismatch: got %q want %q", res.Entries[0].Hash, sha256HexString("hello sync"))
	}

	// Custom glob exclude + always excluding .cf-sync-trash
	resCustom := ScanSyncManifest(SyncManifestReq{
		Root:     root,
		Excludes: []string{".git", "node_modules", ".DS_Store", "Thumbs.db", "*.log"},
	})
	if !resCustom.OK || resCustom.TotalFiles != 2 {
		t.Fatalf("expected 2 files with *.log excluded, got %+v", resCustom)
	}

	// Truncation via max_files
	resTrunc := ScanSyncManifest(SyncManifestReq{
		Root:     root,
		MaxFiles: 1,
	})
	if !resTrunc.OK || resTrunc.TotalFiles != 1 || !resTrunc.Truncated {
		t.Fatalf("expected truncated=true total=1, got %+v", resTrunc)
	}
}

func TestResolveSafeSyncPathBlocksTraversal(t *testing.T) {
	root := t.TempDir()

	valid := []string{
		"file.txt",
		"sub/dir/file.txt",
		"sub/dir/with spaces.md",
	}
	for _, rel := range valid {
		abs, clean, err := resolveSafeSyncPath(root, rel)
		if err != nil {
			t.Fatalf("resolveSafeSyncPath(%q) unexpected error: %v", rel, err)
		}
		if clean != rel {
			t.Fatalf("clean=%q want %q", clean, rel)
		}
		if !strings.HasPrefix(abs, root) {
			t.Fatalf("abs %q not under root %q", abs, root)
		}
	}

	blocked := []string{
		"",
		".",
		"..",
		"../secret.txt",
		"a/../../secret.txt",
		`/etc/passwd`,
		`\windows\win.ini`,
		`C:\Windows\win.ini`,
		`C:relative.txt`,
		"a/\x00/b",
		".cf-sync-trash/old.txt",
		"sub/.cf-sync-trash/old.txt",
		"a//b",
	}
	for _, rel := range blocked {
		if abs, _, err := resolveSafeSyncPath(root, rel); err == nil {
			t.Fatalf("resolveSafeSyncPath(%q) expected traversal error, got %q", rel, abs)
		}
	}
}

func TestSyncGrantValidation(t *testing.T) {
	sm := NewSyncManager()
	root := t.TempDir()

	res, err := sm.RegisterGrant(SyncGrantReq{
		SyncToken:   "tok-valid-1234567890",
		Root:        root,
		AllowWrite:  true,
		BackupTrash: true,
		TTLSec:      60,
	})
	if err != nil || !res.OK {
		t.Fatalf("RegisterGrant failed: %v %+v", err, res)
	}

	if _, err := sm.ValidateGrant("tok-valid-1234567890", true); err != nil {
		t.Fatalf("ValidateGrant valid token failed: %v", err)
	}
	if _, err := sm.ValidateGrant("tok-wrong-1234567890", true); err == nil {
		t.Fatal("expected invalid token to be rejected")
	}

	// Read-only grant rejects write
	_, err = sm.RegisterGrant(SyncGrantReq{
		SyncToken:  "tok-readonly-123456",
		Root:       root,
		AllowWrite: false,
		TTLSec:     60,
	})
	if err != nil {
		t.Fatalf("RegisterGrant readonly failed: %v", err)
	}
	if _, err := sm.ValidateGrant("tok-readonly-123456", false); err != nil {
		t.Fatalf("ValidateGrant readonly (requireWrite=false) failed: %v", err)
	}
	if _, err := sm.ValidateGrant("tok-readonly-123456", true); err == nil {
		t.Fatal("expected readonly grant to reject requireWrite=true")
	}

	// Expired grant rejected
	sm.mu.Lock()
	sm.grants["tok-valid-1234567890"].Exp = time.Now().Add(-1 * time.Second)
	sm.mu.Unlock()
	if _, err := sm.ValidateGrant("tok-valid-1234567890", true); err == nil {
		t.Fatal("expected expired grant to be rejected")
	}
}

func TestAtomicWriteAndBackupToTrash(t *testing.T) {
	root := t.TempDir()
	mtime1 := time.Date(2025, 6, 15, 10, 30, 0, 0, time.UTC).UnixMilli()

	n, err := atomicWriteSyncFile(root, "docs/note.txt", strings.NewReader("version 1"), mtime1, true)
	if err != nil || n != 9 {
		t.Fatalf("first atomicWriteSyncFile failed: n=%d err=%v", n, err)
	}

	target := filepath.Join(root, "docs", "note.txt")
	fi, err := os.Stat(target)
	if err != nil {
		t.Fatal(err)
	}
	if fi.ModTime().Unix() != time.UnixMilli(mtime1).Unix() {
		t.Fatalf("mtime not preserved: got %v want %v", fi.ModTime(), time.UnixMilli(mtime1))
	}

	// Overwrite with backupTrash=true -> version 1 must be moved to .cf-sync-trash
	mtime2 := time.Date(2025, 7, 1, 12, 0, 0, 0, time.UTC).UnixMilli()
	n2, err := atomicWriteSyncFile(root, "docs/note.txt", strings.NewReader("version 2 updated"), mtime2, true)
	if err != nil || n2 != 17 {
		t.Fatalf("second atomicWriteSyncFile failed: n=%d err=%v", n2, err)
	}

	gotBytes, err := os.ReadFile(target)
	if err != nil || string(gotBytes) != "version 2 updated" {
		t.Fatalf("unexpected target contents: %q err=%v", string(gotBytes), err)
	}

	// Verify backup exists in .cf-sync-trash
	trashMatches, err := filepath.Glob(filepath.Join(root, syncTrashDirName, "*", "docs", "note.txt"))
	if err != nil || len(trashMatches) != 1 {
		t.Fatalf("expected 1 backup file in .cf-sync-trash, got %v (err=%v)", trashMatches, err)
	}
	backedUp, err := os.ReadFile(trashMatches[0])
	if err != nil || string(backedUp) != "version 1" {
		t.Fatalf("unexpected trash backup content: %q err=%v", string(backedUp), err)
	}

	// Verify no leftover .tmp files in docs/
	entries, _ := os.ReadDir(filepath.Join(root, "docs"))
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), ".tmp") {
			t.Fatalf("leftover temp file found: %s", e.Name())
		}
	}

	// Delete with backupTrash=true
	if err := deleteSyncFile(root, "docs/note.txt", true); err != nil {
		t.Fatalf("deleteSyncFile failed: %v", err)
	}
	if _, err := os.Stat(target); !os.IsNotExist(err) {
		t.Fatalf("expected target file to be removed, stat err=%v", err)
	}
}

func TestSyncFileRecvChunkedWS(t *testing.T) {
	sm := NewSyncManager()
	root := t.TempDir()
	token := "ws-sync-token-abcdef1234"

	if _, err := sm.RegisterGrant(SyncGrantReq{
		SyncToken:   token,
		Root:        root,
		AllowWrite:  true,
		BackupTrash: true,
	}); err != nil {
		t.Fatal(err)
	}

	// Pre-existing file to verify trash backup via WS receiver
	existing := filepath.Join(root, "pkg", "data.bin")
	if err := os.MkdirAll(filepath.Dir(existing), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(existing, []byte("old-binary"), 0o644); err != nil {
		t.Fatal(err)
	}

	mtime := time.Date(2025, 8, 20, 8, 0, 0, 0, time.UTC).UnixMilli()
	part1 := []byte("chunk-zero-")
	part2 := []byte("chunk-one-final")

	ack0 := sm.ProcessFileRecv(SyncFileRecvPayload{
		TransferID: "tx-1",
		SyncToken:  token,
		Rel:        "pkg/data.bin",
		Action:     "copy",
		Seq:        0,
		EOF:        false,
		DataB64:    base64.StdEncoding.EncodeToString(part1),
		Mtime:      mtime,
	})
	if !ack0.OK || ack0.EOF || ack0.Bytes != int64(len(part1)) {
		t.Fatalf("unexpected ack0: %+v", ack0)
	}

	ack1 := sm.ProcessFileRecv(SyncFileRecvPayload{
		TransferID: "tx-1",
		SyncToken:  token,
		Rel:        "pkg/data.bin",
		Action:     "copy",
		Seq:        1,
		EOF:        true,
		DataB64:    base64.StdEncoding.EncodeToString(part2),
		Mtime:      mtime,
	})
	if !ack1.OK || !ack1.EOF || ack1.Bytes != int64(len(part1)+len(part2)) {
		t.Fatalf("unexpected ack1: %+v", ack1)
	}

	got, err := os.ReadFile(existing)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, append(part1, part2...)) {
		t.Fatalf("unexpected file bytes: %q", string(got))
	}

	// Reject traversal over WS
	badAck := sm.ProcessFileRecv(SyncFileRecvPayload{
		TransferID: "tx-bad",
		SyncToken:  token,
		Rel:        "../escape.txt",
		Action:     "copy",
		Seq:        0,
		EOF:        true,
		DataB64:    base64.StdEncoding.EncodeToString([]byte("evil")),
	})
	if badAck.OK || badAck.Error == "" {
		t.Fatalf("expected traversal rejection, got %+v", badAck)
	}
}

func TestSyncLANDirectEndToEnd(t *testing.T) {
	srcRoot := t.TempDir()
	dstRoot := t.TempDir()

	// Seed source files
	if err := os.MkdirAll(filepath.Join(srcRoot, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(srcRoot, "sub", "hello.txt"), []byte("hello over LAN!"), 0o644); err != nil {
		t.Fatal(err)
	}
	// Seed extra file on dst to be deleted
	if err := os.WriteFile(filepath.Join(dstRoot, "stale.txt"), []byte("remove me"), 0o644); err != nil {
		t.Fatal(err)
	}

	peerSM := NewSyncManager()
	token := "lan-direct-token-987654321"
	if _, err := peerSM.RegisterGrant(SyncGrantReq{
		SyncToken:   token,
		Root:        dstRoot,
		AllowWrite:  true,
		BackupTrash: true,
	}); err != nil {
		t.Fatal(err)
	}

	mux := http.NewServeMux()
	RegisterSyncHTTPHandlersWithManager(mux, "peer-dev-1", peerSM)
	srv := httptest.NewServer(mux)
	defer srv.Close()

	// Unauthorized ping must return 403
	unauthResp, err := http.Get(srv.URL + "/_rc_sync_ping")
	if err != nil {
		t.Fatal(err)
	}
	_ = unauthResp.Body.Close()
	if unauthResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for unauthorized ping, got %d", unauthResp.StatusCode)
	}

	// Run HandleSyncExec targeting our httptest peer over LAN
	var progressCount int
	var finalMsg SignalMessage
	execPayload := mustJSON(SyncExecReq{
		JobID:        "job-lan-1",
		Root:         srcRoot,
		SyncToken:    token,
		PeerDeviceID: "peer-dev-1",
		PeerLANURLs:  []string{srv.URL},
		Items: []SyncExecItem{
			{Rel: "sub/hello.txt", Action: "copy"},
			{Rel: "stale.txt", Action: "delete"},
		},
	})
	HandleSyncExec("req-sync-1", execPayload, func(m SignalMessage) {
		switch m.Type {
		case "sync_progress":
			progressCount++
		case "sync_exec_res":
			finalMsg = m
		}
	})

	if finalMsg.Type != "sync_exec_res" || finalMsg.ReqID != "req-sync-1" {
		t.Fatalf("unexpected final message: %+v", finalMsg)
	}
	var execRes SyncExecRes
	if err := json.Unmarshal(finalMsg.Payload, &execRes); err != nil {
		t.Fatal(err)
	}
	if !execRes.OK || execRes.Transport != "lan" || execRes.Copied != 1 || execRes.Deleted != 1 || execRes.Failed != 0 {
		t.Fatalf("unexpected execRes: %+v", execRes)
	}
	if progressCount == 0 {
		t.Fatal("expected at least one sync_progress message")
	}

	copiedData, err := os.ReadFile(filepath.Join(dstRoot, "sub", "hello.txt"))
	if err != nil || string(copiedData) != "hello over LAN!" {
		t.Fatalf("unexpected destination file content: %q err=%v", string(copiedData), err)
	}
	if _, err := os.Stat(filepath.Join(dstRoot, "stale.txt")); !os.IsNotExist(err) {
		t.Fatalf("expected stale.txt to be deleted, stat err=%v", err)
	}
}
