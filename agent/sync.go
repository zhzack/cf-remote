package main

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	syncDefaultMaxFiles    = 5000
	syncHardMaxFiles       = 50000
	syncMaxHashFileBytes   = 50 * 1024 * 1024 // 50 MB
	syncDefaultGrantTTLSec = 900              // 15 minutes
	syncMaxGrantTTLSec     = 3600             // 60 minutes
	syncLANProbeTimeout    = 350 * time.Millisecond
	syncTrashDirName       = ".cf-sync-trash"
	syncInFlightStaleTTL   = 5 * time.Minute
)

var defaultSyncExcludes = []string{
	".git",
	"node_modules",
	".DS_Store",
	"Thumbs.db",
	syncTrashDirName,
}

type SyncManifestReq struct {
	Root        string   `json:"root"`
	Path        string   `json:"path,omitempty"`
	Excludes    []string `json:"excludes,omitempty"`
	ComputeHash bool     `json:"compute_hash,omitempty"`
	MaxFiles    int      `json:"max_files,omitempty"`
}

type SyncManifestEntry struct {
	Rel   string `json:"rel"`
	Size  int64  `json:"size"`
	Mtime int64  `json:"mtime"`
	Hash  string `json:"hash,omitempty"`
}

type SyncManifestRes struct {
	OK         bool                `json:"ok"`
	Root       string              `json:"root,omitempty"`
	Entries    []SyncManifestEntry `json:"entries"`
	TotalFiles int                 `json:"total_files"`
	Truncated  bool                `json:"truncated,omitempty"`
	Error      string              `json:"error,omitempty"`
}

type SyncGrantReq struct {
	SyncToken   string `json:"sync_token"`
	Root        string `json:"root"`
	DstPath     string `json:"dst_path,omitempty"`
	Path        string `json:"path,omitempty"`
	AllowWrite  bool   `json:"allow_write"`
	BackupTrash bool   `json:"backup_trash"`
	TTLSec      int    `json:"ttl_sec,omitempty"`
}

type SyncGrantRes struct {
	OK    bool   `json:"ok"`
	Root  string `json:"root,omitempty"`
	Exp   int64  `json:"exp,omitempty"`
	Error string `json:"error,omitempty"`
}

type SyncExecItem struct {
	Rel    string `json:"rel"`
	Action string `json:"action"` // "copy" | "delete"
	Size   int64  `json:"size,omitempty"`
	Mtime  int64  `json:"mtime,omitempty"`
}

type SyncExecReq struct {
	JobID          string         `json:"job_id,omitempty"`
	Root           string         `json:"root"`
	SrcPath        string         `json:"src_path,omitempty"`
	Path           string         `json:"path,omitempty"`
	Items          []SyncExecItem `json:"items"`
	Files          []SyncExecItem `json:"files,omitempty"`
	SyncToken      string         `json:"sync_token"`
	PeerDeviceID   string         `json:"peer_device_id"`
	PeerLANURLs    []string       `json:"peer_lan_urls,omitempty"`
	RelayHTTPURL   string         `json:"relay_http_url,omitempty"`
	RelaySyncToken string         `json:"relay_sync_token,omitempty"`
}

type SyncProgressPayload struct {
	JobID            string `json:"job_id,omitempty"`
	Transport        string `json:"transport"`
	CurrentRel       string `json:"current_rel,omitempty"`
	Completed        int    `json:"completed"`
	Total            int    `json:"total"`
	Copied           int    `json:"copied"`
	Deleted          int    `json:"deleted"`
	Failed           int    `json:"failed"`
	BytesTransferred int64  `json:"bytes_transferred"`
}

type SyncExecRes struct {
	OK               bool     `json:"ok"`
	JobID            string   `json:"job_id,omitempty"`
	Transport        string   `json:"transport,omitempty"`
	Total            int      `json:"total"`
	Copied           int      `json:"copied"`
	Deleted          int      `json:"deleted"`
	Failed           int      `json:"failed"`
	BytesTransferred int64    `json:"bytes_transferred"`
	DurationMS       int64    `json:"duration_ms"`
	Errors           []string `json:"errors,omitempty"`
	Error            string   `json:"error,omitempty"`
}

type SyncFileRecvPayload struct {
	TransferID string `json:"transfer_id,omitempty"`
	SyncToken  string `json:"sync_token"`
	Rel        string `json:"rel"`
	Action     string `json:"action"` // "copy" | "delete"
	Seq        int    `json:"seq"`
	EOF        bool   `json:"eof"`
	DataB64    string `json:"data_b64,omitempty"`
	Mtime      int64  `json:"mtime,omitempty"`
}

type SyncFileAckPayload struct {
	OK         bool   `json:"ok"`
	TransferID string `json:"transfer_id,omitempty"`
	Rel        string `json:"rel,omitempty"`
	Seq        int    `json:"seq"`
	EOF        bool   `json:"eof,omitempty"`
	Bytes      int64  `json:"bytes,omitempty"`
	Error      string `json:"error,omitempty"`
}

type syncGrant struct {
	Token       string
	Root        string
	AllowWrite  bool
	BackupTrash bool
	Exp         time.Time
}

type syncInFlightFile struct {
	targetPath  string
	tmpPath     string
	rel         string
	root        string
	backupTrash bool
	file        *os.File
	expectedSeq int
	written     int64
	lastActive  time.Time
}

type SyncManager struct {
	mu       sync.Mutex
	grants   map[string]*syncGrant
	inFlight map[string]*syncInFlightFile
}

var globalSyncManager = NewSyncManager()

func NewSyncManager() *SyncManager {
	return &SyncManager{
		grants:   make(map[string]*syncGrant),
		inFlight: make(map[string]*syncInFlightFile),
	}
}

func expandSyncRoot(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", errors.New("root directory is required")
	}
	if s == "__DESKTOP__" || strings.HasPrefix(s, "__DESKTOP__/") || strings.HasPrefix(s, `__DESKTOP__\`) {
		home, err := os.UserHomeDir()
		if err != nil || home == "" {
			return "", errors.New("cannot resolve user home directory")
		}
		desktop := filepath.Join(home, "Desktop")
		if info, stErr := os.Stat(desktop); stErr != nil || !info.IsDir() {
			desktop = home
		}
		rest := strings.TrimPrefix(s, "__DESKTOP__")
		rest = strings.TrimLeft(rest, `/\`)
		if rest == "" {
			s = desktop
		} else {
			s = filepath.Join(desktop, filepath.FromSlash(strings.ReplaceAll(rest, `\`, "/")))
		}
	} else if s == "~" || strings.HasPrefix(s, "~/") || strings.HasPrefix(s, `~\`) {
		home, err := os.UserHomeDir()
		if err != nil || home == "" {
			return "", errors.New("cannot resolve user home directory")
		}
		rest := strings.TrimLeft(s[1:], `/\`)
		if rest == "" {
			s = home
		} else {
			s = filepath.Join(home, filepath.FromSlash(strings.ReplaceAll(rest, `\`, "/")))
		}
	}
	abs, err := filepath.Abs(filepath.Clean(s))
	if err != nil {
		return "", err
	}
	return abs, nil
}

func normalizeSyncExcludes(custom []string) []string {
	seen := make(map[string]bool)
	var out []string
	add := func(p string) {
		p = strings.TrimSpace(strings.ReplaceAll(p, `\`, "/"))
		p = strings.Trim(p, "/")
		if p == "" || seen[p] {
			return
		}
		seen[p] = true
		out = append(out, p)
	}
	if len(custom) == 0 {
		for _, d := range defaultSyncExcludes {
			add(d)
		}
	} else {
		for _, c := range custom {
			add(c)
		}
		add(syncTrashDirName)
	}
	return out
}

func matchesSyncExclude(rel string, excludes []string) bool {
	if rel == "" || rel == "." {
		return false
	}
	parts := strings.Split(rel, "/")
	for _, pat := range excludes {
		if pat == rel {
			return true
		}
		if ok, err := filepath.Match(pat, rel); err == nil && ok {
			return true
		}
		for _, seg := range parts {
			if seg == pat {
				return true
			}
			if ok, err := filepath.Match(pat, seg); err == nil && ok {
				return true
			}
		}
	}
	return false
}

func sha256FileHex(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// ScanSyncManifest walks root and returns deterministic relative-path file metadata.
func ScanSyncManifest(req SyncManifestReq) SyncManifestRes {
	absRoot, err := expandSyncRoot(req.Root)
	if err != nil {
		return SyncManifestRes{OK: false, Entries: []SyncManifestEntry{}, Error: err.Error()}
	}
	info, err := os.Stat(absRoot)
	if err != nil {
		return SyncManifestRes{OK: false, Root: absRoot, Entries: []SyncManifestEntry{}, Error: err.Error()}
	}
	if !info.IsDir() {
		return SyncManifestRes{OK: false, Root: absRoot, Entries: []SyncManifestEntry{}, Error: "root path is not a directory"}
	}

	maxFiles := req.MaxFiles
	if maxFiles <= 0 {
		maxFiles = syncDefaultMaxFiles
	}
	if maxFiles > syncHardMaxFiles {
		maxFiles = syncHardMaxFiles
	}
	excludes := normalizeSyncExcludes(req.Excludes)

	entries := make([]SyncManifestEntry, 0, 128)
	truncated := false

	walkErr := filepath.WalkDir(absRoot, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			// Skip unreadable entries rather than aborting the whole tree scan
			if path == absRoot {
				return err
			}
			return nil
		}
		// Skip symlinks to prevent directory loops and root escapes
		if d.Type()&os.ModeSymlink != 0 {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}

		relOS, relErr := filepath.Rel(absRoot, path)
		if relErr != nil || relOS == "." {
			return nil
		}
		rel := filepath.ToSlash(relOS)

		if matchesSyncExclude(rel, excludes) {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if d.IsDir() {
			return nil
		}

		if len(entries) >= maxFiles {
			truncated = true
			return filepath.SkipAll
		}

		fi, iErr := d.Info()
		if iErr != nil || !fi.Mode().IsRegular() {
			return nil
		}

		entry := SyncManifestEntry{
			Rel:   rel,
			Size:  fi.Size(),
			Mtime: fi.ModTime().UnixMilli(),
		}
		if req.ComputeHash && fi.Size() <= syncMaxHashFileBytes {
			if h, hErr := sha256FileHex(path); hErr == nil {
				entry.Hash = h
			}
		}
		entries = append(entries, entry)
		return nil
	})

	if walkErr != nil {
		return SyncManifestRes{OK: false, Root: absRoot, Entries: []SyncManifestEntry{}, Error: walkErr.Error()}
	}

	sort.Slice(entries, func(i, j int) bool {
		return entries[i].Rel < entries[j].Rel
	})

	return SyncManifestRes{
		OK:         true,
		Root:       absRoot,
		Entries:    entries,
		TotalFiles: len(entries),
		Truncated:  truncated,
	}
}

func HandleSyncManifest(reqID string, rawPayload json.RawMessage, sendSig func(SignalMessage)) {
	var req SyncManifestReq
	if err := json.Unmarshal(rawPayload, &req); err != nil {
		sendSig(SignalMessage{
			Type:    "sync_manifest_res",
			ReqID:   reqID,
			Payload: mustJSON(SyncManifestRes{OK: false, Entries: []SyncManifestEntry{}, Error: "invalid sync_manifest payload: " + err.Error()}),
		})
		return
	}
	if strings.TrimSpace(req.Root) == "" && strings.TrimSpace(req.Path) != "" {
		req.Root = req.Path
	}
	res := ScanSyncManifest(req)
	sendSig(SignalMessage{
		Type:    "sync_manifest_res",
		ReqID:   reqID,
		Payload: mustJSON(res),
	})
}

// resolveSafeSyncPath validates a relative path and ensures it stays strictly inside rootDir.
func resolveSafeSyncPath(rootDir, rawRel string) (absTarget string, cleanRel string, err error) {
	if strings.TrimSpace(rootDir) == "" {
		return "", "", errors.New("empty sync root")
	}
	absRoot, err := filepath.Abs(filepath.Clean(rootDir))
	if err != nil {
		return "", "", err
	}

	if rawRel == "" {
		return "", "", errors.New("empty relative path")
	}
	if strings.ContainsRune(rawRel, '\x00') {
		return "", "", errors.New("invalid null byte in path")
	}
	if strings.HasPrefix(rawRel, "/") || strings.HasPrefix(rawRel, `\`) {
		return "", "", errors.New("absolute paths are not allowed")
	}
	// Reject Windows drive prefixes like "C:foo" or "C:/foo"
	if len(rawRel) >= 2 && rawRel[1] == ':' && ((rawRel[0] >= 'A' && rawRel[0] <= 'Z') || (rawRel[0] >= 'a' && rawRel[0] <= 'z')) {
		return "", "", errors.New("drive-prefixed paths are not allowed")
	}

	norm := strings.ReplaceAll(rawRel, `\`, "/")
	segments := strings.Split(norm, "/")
	for _, seg := range segments {
		if seg == "" || seg == "." || seg == ".." || seg == syncTrashDirName {
			return "", "", fmt.Errorf("forbidden path segment %q in %q", seg, rawRel)
		}
	}
	cleanRel = strings.Join(segments, "/")

	joined := filepath.Join(absRoot, filepath.FromSlash(cleanRel))
	absTarget, err = filepath.Abs(joined)
	if err != nil {
		return "", "", err
	}

	checkRel, err := filepath.Rel(absRoot, absTarget)
	if err != nil {
		return "", "", err
	}
	if checkRel == "." || checkRel == ".." || strings.HasPrefix(checkRel, ".."+string(filepath.Separator)) || filepath.IsAbs(checkRel) {
		return "", "", fmt.Errorf("path escapes sync root: %q", rawRel)
	}

	// Ensure no existing path component inside absRoot is a symlink
	cur := absRoot
	for _, seg := range segments {
		cur = filepath.Join(cur, seg)
		if fi, lErr := os.Lstat(cur); lErr == nil {
			if fi.Mode()&os.ModeSymlink != 0 {
				return "", "", fmt.Errorf("symlink traversal forbidden: %q", rawRel)
			}
		} else {
			break
		}
	}

	return absTarget, cleanRel, nil
}

func backupToSyncTrash(rootDir, targetPath, cleanRel string) error {
	fi, err := os.Lstat(targetPath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	if fi.IsDir() {
		return errors.New("refusing to overwrite directory with file")
	}

	tsDir := time.Now().Format("20060102-150405")
	trashPath := filepath.Join(rootDir, syncTrashDirName, tsDir, filepath.FromSlash(cleanRel))
	if err := os.MkdirAll(filepath.Dir(trashPath), 0o755); err != nil {
		return err
	}
	if err := os.Rename(targetPath, trashPath); err == nil {
		return nil
	}
	// Fallback copy+remove if rename fails across volumes
	src, err := os.Open(targetPath)
	if err != nil {
		return err
	}
	dst, err := os.Create(trashPath)
	if err != nil {
		_ = src.Close()
		return err
	}
	_, copyErr := io.Copy(dst, src)
	closeErr := dst.Close()
	_ = src.Close()
	if copyErr != nil {
		_ = os.Remove(trashPath)
		return copyErr
	}
	if closeErr != nil {
		_ = os.Remove(trashPath)
		return closeErr
	}
	return os.Remove(targetPath)
}

func atomicWriteSyncFile(rootDir, rawRel string, r io.Reader, mtimeMs int64, backupTrash bool) (int64, error) {
	targetPath, cleanRel, err := resolveSafeSyncPath(rootDir, rawRel)
	if err != nil {
		return 0, err
	}
	parentDir := filepath.Dir(targetPath)
	if err := os.MkdirAll(parentDir, 0o755); err != nil {
		return 0, err
	}

	tmpFile, err := os.CreateTemp(parentDir, ".cfsync-*.tmp")
	if err != nil {
		return 0, err
	}
	tmpPath := tmpFile.Name()
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = os.Remove(tmpPath)
		}
	}()

	written, copyErr := io.Copy(tmpFile, r)
	closeErr := tmpFile.Close()
	if copyErr != nil {
		return 0, copyErr
	}
	if closeErr != nil {
		return 0, closeErr
	}

	if mtimeMs > 0 {
		mt := time.UnixMilli(mtimeMs)
		_ = os.Chtimes(tmpPath, mt, mt)
	}

	if backupTrash {
		if err := backupToSyncTrash(rootDir, targetPath, cleanRel); err != nil {
			return 0, fmt.Errorf("backup to trash failed: %w", err)
		}
	}

	if err := os.Rename(tmpPath, targetPath); err != nil {
		return 0, err
	}
	cleanupTmp = false

	if mtimeMs > 0 {
		mt := time.UnixMilli(mtimeMs)
		_ = os.Chtimes(targetPath, mt, mt)
	}
	return written, nil
}

func deleteSyncFile(rootDir, rawRel string, backupTrash bool) error {
	targetPath, cleanRel, err := resolveSafeSyncPath(rootDir, rawRel)
	if err != nil {
		return err
	}
	if _, statErr := os.Lstat(targetPath); os.IsNotExist(statErr) {
		return nil
	}
	if backupTrash {
		return backupToSyncTrash(rootDir, targetPath, cleanRel)
	}
	return os.Remove(targetPath)
}

func (sm *SyncManager) RegisterGrant(req SyncGrantReq) (SyncGrantRes, error) {
	token := strings.TrimSpace(req.SyncToken)
	if len(token) < 8 {
		return SyncGrantRes{OK: false, Error: "invalid or missing sync_token"}, errors.New("invalid sync_token")
	}
	rootRaw := strings.TrimSpace(req.Root)
	if rootRaw == "" {
		rootRaw = strings.TrimSpace(req.DstPath)
	}
	if rootRaw == "" {
		rootRaw = strings.TrimSpace(req.Path)
	}
	absRoot, err := expandSyncRoot(rootRaw)
	if err != nil {
		return SyncGrantRes{OK: false, Error: err.Error()}, err
	}
	if req.AllowWrite {
		if err := os.MkdirAll(absRoot, 0o755); err != nil {
			return SyncGrantRes{OK: false, Error: err.Error()}, err
		}
	} else {
		if st, stErr := os.Stat(absRoot); stErr != nil || !st.IsDir() {
			return SyncGrantRes{OK: false, Error: "sync root directory does not exist"}, errors.New("root not found")
		}
	}

	ttlSec := req.TTLSec
	if ttlSec <= 0 {
		ttlSec = syncDefaultGrantTTLSec
	}
	if ttlSec > syncMaxGrantTTLSec {
		ttlSec = syncMaxGrantTTLSec
	}
	exp := time.Now().Add(time.Duration(ttlSec) * time.Second)

	sm.mu.Lock()
	sm.purgeExpiredLocked(time.Now())
	sm.grants[token] = &syncGrant{
		Token:       token,
		Root:        absRoot,
		AllowWrite:  req.AllowWrite,
		BackupTrash: req.BackupTrash,
		Exp:         exp,
	}
	sm.mu.Unlock()

	return SyncGrantRes{
		OK:   true,
		Root: absRoot,
		Exp:  exp.UnixMilli(),
	}, nil
}

func (sm *SyncManager) ValidateGrant(token string, requireWrite bool) (*syncGrant, error) {
	tok := strings.TrimSpace(token)
	if tok == "" {
		return nil, errors.New("missing sync token")
	}
	now := time.Now()
	sm.mu.Lock()
	defer sm.mu.Unlock()
	sm.purgeExpiredLocked(now)

	var matched *syncGrant
	for k, g := range sm.grants {
		if subtle.ConstantTimeCompare([]byte(k), []byte(tok)) == 1 {
			matched = g
			break
		}
	}
	if matched == nil {
		return nil, errors.New("invalid or expired sync token")
	}
	if now.After(matched.Exp) {
		delete(sm.grants, matched.Token)
		return nil, errors.New("sync token expired")
	}
	if requireWrite && !matched.AllowWrite {
		return nil, errors.New("sync grant does not allow write")
	}
	copyGrant := *matched
	return &copyGrant, nil
}

func (sm *SyncManager) purgeExpiredLocked(now time.Time) {
	for k, g := range sm.grants {
		if now.After(g.Exp) {
			delete(sm.grants, k)
		}
	}
	for k, st := range sm.inFlight {
		if now.Sub(st.lastActive) > syncInFlightStaleTTL {
			_ = st.file.Close()
			_ = os.Remove(st.tmpPath)
			delete(sm.inFlight, k)
		}
	}
}

func HandleSyncGrant(reqID string, rawPayload json.RawMessage, sendSig func(SignalMessage)) {
	var req SyncGrantReq
	if err := json.Unmarshal(rawPayload, &req); err != nil {
		sendSig(SignalMessage{
			Type:    "sync_grant_res",
			ReqID:   reqID,
			Payload: mustJSON(SyncGrantRes{OK: false, Error: "invalid sync_grant payload: " + err.Error()}),
		})
		return
	}
	res, _ := globalSyncManager.RegisterGrant(req)
	sendSig(SignalMessage{
		Type:    "sync_grant_res",
		ReqID:   reqID,
		Payload: mustJSON(res),
	})
}

func decodeBase64URL(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", errors.New("empty encoded path")
	}
	b, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		b, err = base64.URLEncoding.DecodeString(s)
		if err != nil {
			return "", err
		}
	}
	return string(b), nil
}

func encodeBase64URL(s string) string {
	return base64.RawURLEncoding.EncodeToString([]byte(s))
}

func writeSyncJSON(w http.ResponseWriter, status int, v interface{}) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

// RegisterSyncHTTPHandlers exposes authenticated LAN direct transfer endpoints on the LAN server.
func RegisterSyncHTTPHandlers(mux *http.ServeMux, deviceID string) {
	RegisterSyncHTTPHandlersWithManager(mux, deviceID, globalSyncManager)
}

func RegisterSyncHTTPHandlersWithManager(mux *http.ServeMux, deviceID string, sm *SyncManager) {
	mux.HandleFunc("/_rc_sync_ping", func(w http.ResponseWriter, r *http.Request) {
		token := r.Header.Get("X-Sync-Token")
		if _, err := sm.ValidateGrant(token, false); err != nil {
			writeSyncJSON(w, http.StatusForbidden, map[string]interface{}{
				"ok":    false,
				"error": err.Error(),
			})
			return
		}
		writeSyncJSON(w, http.StatusOK, map[string]interface{}{
			"ok":        true,
			"device_id": deviceID,
			"granted":   true,
		})
	})

	mux.HandleFunc("/_rc_sync_put", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost && r.Method != http.MethodPut {
			writeSyncJSON(w, http.StatusMethodNotAllowed, map[string]interface{}{"ok": false, "error": "method not allowed"})
			return
		}
		grant, err := sm.ValidateGrant(r.Header.Get("X-Sync-Token"), true)
		if err != nil {
			writeSyncJSON(w, http.StatusForbidden, map[string]interface{}{"ok": false, "error": err.Error()})
			return
		}

		rel := ""
		if encRel := r.Header.Get("X-Sync-Rel"); encRel != "" {
			rel, err = decodeBase64URL(encRel)
			if err != nil {
				writeSyncJSON(w, http.StatusBadRequest, map[string]interface{}{"ok": false, "error": "invalid X-Sync-Rel header"})
				return
			}
		} else {
			rel = r.URL.Query().Get("rel")
		}

		var mtimeMs int64
		if mStr := strings.TrimSpace(r.Header.Get("X-Sync-Mtime")); mStr != "" {
			if parsed, pErr := strconv.ParseInt(mStr, 10, 64); pErr == nil && parsed > 0 {
				mtimeMs = parsed
			}
		}

		written, wErr := atomicWriteSyncFile(grant.Root, rel, r.Body, mtimeMs, grant.BackupTrash)
		if wErr != nil {
			writeSyncJSON(w, http.StatusBadRequest, map[string]interface{}{"ok": false, "error": wErr.Error()})
			return
		}
		writeSyncJSON(w, http.StatusOK, map[string]interface{}{
			"ok":    true,
			"rel":   rel,
			"bytes": written,
		})
	})

	mux.HandleFunc("/_rc_sync_del", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost && r.Method != http.MethodDelete {
			writeSyncJSON(w, http.StatusMethodNotAllowed, map[string]interface{}{"ok": false, "error": "method not allowed"})
			return
		}
		grant, err := sm.ValidateGrant(r.Header.Get("X-Sync-Token"), true)
		if err != nil {
			writeSyncJSON(w, http.StatusForbidden, map[string]interface{}{"ok": false, "error": err.Error()})
			return
		}

		rel := ""
		if encRel := r.Header.Get("X-Sync-Rel"); encRel != "" {
			rel, err = decodeBase64URL(encRel)
			if err != nil {
				writeSyncJSON(w, http.StatusBadRequest, map[string]interface{}{"ok": false, "error": "invalid X-Sync-Rel header"})
				return
			}
		} else {
			rel = r.URL.Query().Get("rel")
		}

		if dErr := deleteSyncFile(grant.Root, rel, grant.BackupTrash); dErr != nil {
			writeSyncJSON(w, http.StatusBadRequest, map[string]interface{}{"ok": false, "error": dErr.Error()})
			return
		}
		writeSyncJSON(w, http.StatusOK, map[string]interface{}{
			"ok":  true,
			"rel": rel,
		})
	})
}

func (sm *SyncManager) ProcessFileRecv(req SyncFileRecvPayload) SyncFileAckPayload {
	ack := SyncFileAckPayload{
		TransferID: req.TransferID,
		Rel:        req.Rel,
		Seq:        req.Seq,
		EOF:        req.EOF,
	}

	grant, err := sm.ValidateGrant(req.SyncToken, true)
	if err != nil {
		ack.Error = err.Error()
		return ack
	}

	targetPath, cleanRel, err := resolveSafeSyncPath(grant.Root, req.Rel)
	if err != nil {
		ack.Error = err.Error()
		return ack
	}
	ack.Rel = cleanRel

	action := strings.ToLower(strings.TrimSpace(req.Action))
	if action == "" {
		action = "copy"
	}

	if action == "delete" {
		if dErr := deleteSyncFile(grant.Root, cleanRel, grant.BackupTrash); dErr != nil {
			ack.Error = dErr.Error()
			return ack
		}
		ack.OK = true
		ack.EOF = true
		return ack
	}

	if action != "copy" {
		ack.Error = fmt.Errorf("unsupported sync action: %q", req.Action).Error()
		return ack
	}

	key := req.SyncToken + "|" + req.TransferID + "|" + cleanRel
	var chunkData []byte
	if req.DataB64 != "" {
		var decErr error
		chunkData, decErr = base64.StdEncoding.DecodeString(req.DataB64)
		if decErr != nil {
			chunkData, decErr = base64.RawStdEncoding.DecodeString(req.DataB64)
			if decErr != nil {
				ack.Error = "invalid data_b64: " + decErr.Error()
				return ack
			}
		}
	}

	sm.mu.Lock()
	sm.purgeExpiredLocked(time.Now())

	var st *syncInFlightFile
	if req.Seq == 0 {
		if old, exists := sm.inFlight[key]; exists {
			_ = old.file.Close()
			_ = os.Remove(old.tmpPath)
			delete(sm.inFlight, key)
		}
		sm.mu.Unlock()

		parentDir := filepath.Dir(targetPath)
		if mkErr := os.MkdirAll(parentDir, 0o755); mkErr != nil {
			ack.Error = mkErr.Error()
			return ack
		}
		tmpFile, tmpErr := os.CreateTemp(parentDir, ".cfsync-ws-*.tmp")
		if tmpErr != nil {
			ack.Error = tmpErr.Error()
			return ack
		}
		st = &syncInFlightFile{
			targetPath:  targetPath,
			tmpPath:     tmpFile.Name(),
			rel:         cleanRel,
			root:        grant.Root,
			backupTrash: grant.BackupTrash,
			file:        tmpFile,
			expectedSeq: 0,
			lastActive:  time.Now(),
		}

		sm.mu.Lock()
		sm.inFlight[key] = st
	} else {
		var exists bool
		st, exists = sm.inFlight[key]
		if !exists {
			sm.mu.Unlock()
			ack.Error = "transfer session not found for seq > 0"
			return ack
		}
	}

	if req.Seq != st.expectedSeq {
		expected := st.expectedSeq
		_ = st.file.Close()
		_ = os.Remove(st.tmpPath)
		delete(sm.inFlight, key)
		sm.mu.Unlock()
		ack.Error = fmt.Sprintf("out-of-order chunk: got seq=%d expected=%d", req.Seq, expected)
		return ack
	}

	if len(chunkData) > 0 {
		n, wErr := st.file.Write(chunkData)
		if wErr != nil {
			_ = st.file.Close()
			_ = os.Remove(st.tmpPath)
			delete(sm.inFlight, key)
			sm.mu.Unlock()
			ack.Error = wErr.Error()
			return ack
		}
		st.written += int64(n)
	}
	st.expectedSeq++
	st.lastActive = time.Now()
	written := st.written

	if !req.EOF {
		sm.mu.Unlock()
		ack.OK = true
		ack.Bytes = written
		return ack
	}

	// Finalize on EOF
	delete(sm.inFlight, key)
	sm.mu.Unlock()

	if cErr := st.file.Close(); cErr != nil {
		_ = os.Remove(st.tmpPath)
		ack.Error = cErr.Error()
		return ack
	}
	if req.Mtime > 0 {
		mt := time.UnixMilli(req.Mtime)
		_ = os.Chtimes(st.tmpPath, mt, mt)
	}
	if st.backupTrash {
		if bErr := backupToSyncTrash(st.root, st.targetPath, st.rel); bErr != nil {
			_ = os.Remove(st.tmpPath)
			ack.Error = "backup to trash failed: " + bErr.Error()
			return ack
		}
	}
	if rErr := os.Rename(st.tmpPath, st.targetPath); rErr != nil {
		_ = os.Remove(st.tmpPath)
		ack.Error = rErr.Error()
		return ack
	}
	if req.Mtime > 0 {
		mt := time.UnixMilli(req.Mtime)
		_ = os.Chtimes(st.targetPath, mt, mt)
	}

	ack.OK = true
	ack.EOF = true
	ack.Bytes = written
	return ack
}

func HandleSyncFileRecv(reqID string, rawPayload json.RawMessage, sendSig func(SignalMessage)) {
	var req SyncFileRecvPayload
	if err := json.Unmarshal(rawPayload, &req); err != nil {
		sendSig(SignalMessage{
			Type:    "sync_file_ack",
			ReqID:   reqID,
			Payload: mustJSON(SyncFileAckPayload{OK: false, Error: "invalid sync_file_recv payload: " + err.Error()}),
		})
		return
	}
	ack := globalSyncManager.ProcessFileRecv(req)
	sendSig(SignalMessage{
		Type:    "sync_file_ack",
		ReqID:   reqID,
		Payload: mustJSON(ack),
	})
}

func probeReachablePeerLAN(urls []string, syncToken string) string {
	if len(urls) == 0 {
		return ""
	}
	ctx, cancel := context.WithTimeout(context.Background(), syncLANProbeTimeout)
	defer cancel()

	client := &http.Client{
		Transport: &http.Transport{
			Proxy: nil, // Direct LAN only
			DialContext: (&net.Dialer{
				Timeout: syncLANProbeTimeout,
			}).DialContext,
		},
	}

	resultCh := make(chan string, len(urls))
	var wg sync.WaitGroup
	for _, raw := range urls {
		base := strings.TrimRight(strings.TrimSpace(raw), "/")
		if base == "" {
			continue
		}
		wg.Add(1)
		go func(u string) {
			defer wg.Done()
			req, err := http.NewRequestWithContext(ctx, http.MethodGet, u+"/_rc_sync_ping", nil)
			if err != nil {
				return
			}
			req.Header.Set("X-Sync-Token", syncToken)
			resp, err := client.Do(req)
			if err != nil {
				return
			}
			defer resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				return
			}
			var body struct {
				OK bool `json:"ok"`
			}
			if json.NewDecoder(resp.Body).Decode(&body) == nil && body.OK {
				select {
				case resultCh <- u:
				default:
				}
			}
		}(base)
	}

	go func() {
		wg.Wait()
		close(resultCh)
	}()

	select {
	case winner, ok := <-resultCh:
		if ok && winner != "" {
			cancel()
			return winner
		}
	case <-ctx.Done():
	}
	return ""
}

func transferSyncItemLAN(client *http.Client, lanBase, syncToken, absRoot string, item SyncExecItem) (int64, error) {
	action := strings.ToLower(strings.TrimSpace(item.Action))
	if action == "" {
		action = "copy"
	}

	if action == "delete" {
		_, cleanRel, err := resolveSafeSyncPath(absRoot, item.Rel)
		if err != nil {
			return 0, err
		}
		req, err := http.NewRequest(http.MethodPost, lanBase+"/_rc_sync_del", nil)
		if err != nil {
			return 0, err
		}
		req.Header.Set("X-Sync-Token", syncToken)
		req.Header.Set("X-Sync-Rel", encodeBase64URL(cleanRel))
		resp, err := client.Do(req)
		if err != nil {
			return 0, err
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			b, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
			return 0, fmt.Errorf("lan delete failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(b)))
		}
		return 0, nil
	}

	srcPath, cleanRel, err := resolveSafeSyncPath(absRoot, item.Rel)
	if err != nil {
		return 0, err
	}
	f, err := os.Open(srcPath)
	if err != nil {
		return 0, err
	}
	defer f.Close()

	fi, err := f.Stat()
	if err != nil {
		return 0, err
	}
	if fi.IsDir() {
		return 0, errors.New("cannot transfer directory as file")
	}
	mtimeMs := item.Mtime
	if mtimeMs <= 0 {
		mtimeMs = fi.ModTime().UnixMilli()
	}

	req, err := http.NewRequest(http.MethodPost, lanBase+"/_rc_sync_put", f)
	if err != nil {
		return 0, err
	}
	req.ContentLength = fi.Size()
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set("X-Sync-Token", syncToken)
	req.Header.Set("X-Sync-Rel", encodeBase64URL(cleanRel))
	req.Header.Set("X-Sync-Mtime", strconv.FormatInt(mtimeMs, 10))

	resp, err := client.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
		return 0, fmt.Errorf("lan put failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(b)))
	}
	return fi.Size(), nil
}

func transferSyncItemRelay(client *http.Client, relayBase, relaySyncToken, peerDeviceID, syncToken, absRoot string, item SyncExecItem) (int64, error) {
	action := strings.ToLower(strings.TrimSpace(item.Action))
	if action == "" {
		action = "copy"
	}
	endpoint := strings.TrimRight(relayBase, "/") + "/sync-transfer"

	if action == "delete" {
		_, cleanRel, err := resolveSafeSyncPath(absRoot, item.Rel)
		if err != nil {
			return 0, err
		}
		req, err := http.NewRequest(http.MethodPost, endpoint, nil)
		if err != nil {
			return 0, err
		}
		req.Header.Set("X-Sync-Relay-Token", relaySyncToken)
		req.Header.Set("X-Dst-Device-Id", peerDeviceID)
		req.Header.Set("X-Sync-Token", syncToken)
		req.Header.Set("X-Sync-Rel", encodeBase64URL(cleanRel))
		req.Header.Set("X-Sync-Action", "delete")
		resp, err := client.Do(req)
		if err != nil {
			return 0, err
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			b, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
			return 0, fmt.Errorf("relay delete failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(b)))
		}
		return 0, nil
	}

	srcPath, cleanRel, err := resolveSafeSyncPath(absRoot, item.Rel)
	if err != nil {
		return 0, err
	}
	f, err := os.Open(srcPath)
	if err != nil {
		return 0, err
	}
	defer f.Close()

	fi, err := f.Stat()
	if err != nil {
		return 0, err
	}
	if fi.IsDir() {
		return 0, errors.New("cannot transfer directory as file")
	}
	mtimeMs := item.Mtime
	if mtimeMs <= 0 {
		mtimeMs = fi.ModTime().UnixMilli()
	}

	req, err := http.NewRequest(http.MethodPost, endpoint, f)
	if err != nil {
		return 0, err
	}
	req.ContentLength = fi.Size()
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set("X-Sync-Relay-Token", relaySyncToken)
	req.Header.Set("X-Dst-Device-Id", peerDeviceID)
	req.Header.Set("X-Sync-Token", syncToken)
	req.Header.Set("X-Sync-Rel", encodeBase64URL(cleanRel))
	req.Header.Set("X-Sync-Action", "copy")
	req.Header.Set("X-Sync-Mtime", strconv.FormatInt(mtimeMs, 10))

	resp, err := client.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
		return 0, fmt.Errorf("relay copy failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(b)))
	}
	return fi.Size(), nil
}

func HandleSyncExec(reqID string, rawPayload json.RawMessage, sendSig func(SignalMessage)) {
	reply := func(res SyncExecRes) {
		sendSig(SignalMessage{
			Type:    "sync_exec_res",
			ReqID:   reqID,
			Payload: mustJSON(res),
		})
	}

	var req SyncExecReq
	if err := json.Unmarshal(rawPayload, &req); err != nil {
		reply(SyncExecRes{OK: false, Error: "invalid sync_exec payload: " + err.Error()})
		return
	}
	if strings.TrimSpace(req.Root) == "" {
		if strings.TrimSpace(req.SrcPath) != "" {
			req.Root = req.SrcPath
		} else if strings.TrimSpace(req.Path) != "" {
			req.Root = req.Path
		}
	}
	if len(req.Items) == 0 && len(req.Files) > 0 {
		req.Items = req.Files
	}

	absRoot, err := expandSyncRoot(req.Root)
	if err != nil {
		reply(SyncExecRes{OK: false, JobID: req.JobID, Error: err.Error()})
		return
	}
	if strings.TrimSpace(req.SyncToken) == "" {
		reply(SyncExecRes{OK: false, JobID: req.JobID, Error: "sync_token is required"})
		return
	}

	start := time.Now()
	lanBase := probeReachablePeerLAN(req.PeerLANURLs, req.SyncToken)
	transport := "lan"
	if lanBase == "" {
		if strings.TrimSpace(req.RelayHTTPURL) == "" {
			reply(SyncExecRes{
				OK:    false,
				JobID: req.JobID,
				Error: "no reachable peer LAN URL and no relay_http_url provided",
			})
			return
		}
		transport = "relay"
	}

	log.Printf("[Sync] Starting job=%s transport=%s items=%d peer=%s", req.JobID, transport, len(req.Items), req.PeerDeviceID)

	lanClient := &http.Client{
		Timeout: 10 * time.Minute,
		Transport: &http.Transport{
			Proxy: nil,
			DialContext: (&net.Dialer{
				Timeout:   3 * time.Second,
				KeepAlive: 30 * time.Second,
			}).DialContext,
		},
	}
	relayClient := &http.Client{
		Timeout: 10 * time.Minute,
	}

	res := SyncExecRes{
		OK:        true,
		JobID:     req.JobID,
		Transport: transport,
		Total:     len(req.Items),
	}

	lastProgressAt := time.Time{}
	emitProgress := func(currentRel string, completed int, force bool) {
		if !force && !lastProgressAt.IsZero() && time.Since(lastProgressAt) < 250*time.Millisecond {
			return
		}
		lastProgressAt = time.Now()
		sendSig(SignalMessage{
			Type: "sync_progress",
			Payload: mustJSON(SyncProgressPayload{
				JobID:            req.JobID,
				Transport:        transport,
				CurrentRel:       currentRel,
				Completed:        completed,
				Total:            res.Total,
				Copied:           res.Copied,
				Deleted:          res.Deleted,
				Failed:           res.Failed,
				BytesTransferred: res.BytesTransferred,
			}),
		})
	}

	for idx, item := range req.Items {
		action := strings.ToLower(strings.TrimSpace(item.Action))
		if action == "" {
			action = "copy"
		}
		var n int64
		var tErr error
		if transport == "lan" {
			n, tErr = transferSyncItemLAN(lanClient, lanBase, req.SyncToken, absRoot, item)
		} else {
			n, tErr = transferSyncItemRelay(relayClient, req.RelayHTTPURL, req.RelaySyncToken, req.PeerDeviceID, req.SyncToken, absRoot, item)
		}

		if tErr != nil {
			res.Failed++
			if len(res.Errors) < 50 {
				res.Errors = append(res.Errors, fmt.Sprintf("%s (%s): %v", item.Rel, action, tErr))
			}
		} else {
			if action == "delete" {
				res.Deleted++
			} else {
				res.Copied++
				res.BytesTransferred += n
			}
		}
		emitProgress(item.Rel, idx+1, idx+1 == len(req.Items) || len(req.Items) <= 20)
	}

	res.DurationMS = time.Since(start).Milliseconds()
	if res.Failed > 0 {
		res.OK = false
		res.Error = fmt.Sprintf("%d of %d items failed", res.Failed, res.Total)
	}
	reply(res)
}
