package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/pion/webrtc/v4"
)

const (
	fileChunkMagic             = "FL01"
	fileMaxChunkPayload        = 14000
	fileMaxBufferedAmount      = 2 * 1024 * 1024
	fileMaxConcurrentDownloads = 4
)

type fileDCTransport interface {
	SendText(s string) error
	Send(data []byte) error
	BufferedAmount() uint64
	ReadyState() webrtc.DataChannelState
}

type fileControlReq struct {
	Op    string `json:"op"`
	ReqID string `json:"req_id"`
	Path  string `json:"path,omitempty"`
	Dir   string `json:"dir,omitempty"`
	Name  string `json:"name,omitempty"`
	Size  int64  `json:"size,omitempty"`
}

type fileListEntry struct {
	Name    string `json:"name"`
	Path    string `json:"path"`
	IsDir   bool   `json:"is_dir"`
	Size    int64  `json:"size"`
	ModTime int64  `json:"mod_time"`
}

type fileListRes struct {
	Op        string          `json:"op"`
	ReqID     string          `json:"req_id"`
	Path      string          `json:"path"`
	Parent    string          `json:"parent"`
	Sep       string          `json:"sep"`
	IsWindows bool            `json:"is_windows"`
	Entries   []fileListEntry `json:"entries"`
	Error     string          `json:"error,omitempty"`
}

type activeUpload struct {
	reqID      string
	targetPath string
	tmpPath    string
	file       *os.File
	written    int64
	err        error
}

type FileSession struct {
	dc     fileDCTransport
	ctx    context.Context
	cancel context.CancelFunc

	sendMu  sync.Mutex
	mu      sync.Mutex
	closed  bool
	uploads map[string]*activeUpload
	dlSem   chan struct{}
	wg      sync.WaitGroup
}

func NewFileSession(dc fileDCTransport) *FileSession {
	ctx, cancel := context.WithCancel(context.Background())
	return &FileSession{
		dc:      dc,
		ctx:     ctx,
		cancel:  cancel,
		uploads: make(map[string]*activeUpload),
		dlSem:   make(chan struct{}, fileMaxConcurrentDownloads),
	}
}

func attachFilesDataChannel(dc *webrtc.DataChannel) *FileSession {
	fs := NewFileSession(dc)
	dc.OnMessage(func(msg webrtc.DataChannelMessage) {
		fs.HandleMessage(msg.IsString, msg.Data)
	})
	dc.OnClose(func() {
		fs.Close()
	})
	return fs
}

func encodeFileChunk(reqID string, payload []byte) ([]byte, error) {
	if len(reqID) == 0 || len(reqID) > 255 {
		return nil, fmt.Errorf("invalid req_id length: %d", len(reqID))
	}
	if len(payload) > fileMaxChunkPayload {
		return nil, fmt.Errorf("payload too large: %d > %d", len(payload), fileMaxChunkPayload)
	}
	frame := make([]byte, 5+len(reqID)+len(payload))
	copy(frame[0:4], fileChunkMagic)
	frame[4] = byte(len(reqID))
	copy(frame[5:5+len(reqID)], reqID)
	copy(frame[5+len(reqID):], payload)
	return frame, nil
}

func decodeFileChunk(data []byte) (reqID string, payload []byte, ok bool) {
	if len(data) < 5 {
		return "", nil, false
	}
	if string(data[0:4]) != fileChunkMagic {
		return "", nil, false
	}
	idLen := int(data[4])
	if idLen == 0 || len(data) < 5+idLen {
		return "", nil, false
	}
	return string(data[5 : 5+idLen]), data[5+idLen:], true
}

func sanitizeUploadFilename(name string) (string, error) {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		return "", errors.New("empty filename")
	}
	if strings.ContainsRune(trimmed, '\x00') {
		return "", errors.New("invalid null byte in filename")
	}
	// Normalize both Windows and POSIX path separators before extracting basename
	normalized := strings.ReplaceAll(trimmed, "\\", "/")
	// Reject trailing slash (directory-like name)
	if strings.HasSuffix(normalized, "/") {
		return "", errors.New("invalid filename")
	}
	parts := strings.Split(normalized, "/")
	base := strings.TrimSpace(parts[len(parts)-1])
	base = filepath.Base(base)
	if base == "" || base == "." || base == ".." || strings.ContainsAny(base, `/\`) {
		return "", errors.New("invalid filename")
	}
	return base, nil
}

func sanitizeReqIDForTemp(reqID string) string {
	var b strings.Builder
	for _, r := range reqID {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		}
	}
	s := b.String()
	if s == "" {
		return fmt.Sprintf("%d", time.Now().UnixNano())
	}
	if len(s) > 48 {
		s = s[:48]
	}
	return s
}

func isProtectedDeletePath(target string) bool {
	trimmed := strings.TrimSpace(target)
	if trimmed == "" {
		return true
	}
	// Reject bare Windows drive specs like "C:" or "c:"
	if len(trimmed) == 2 && trimmed[1] == ':' && ((trimmed[0] >= 'A' && trimmed[0] <= 'Z') || (trimmed[0] >= 'a' && trimmed[0] <= 'z')) {
		return true
	}
	// Reject Windows drive root strings on any platform (for deterministic cross-platform safety & tests)
	if len(trimmed) == 3 && trimmed[1] == ':' && (trimmed[2] == '\\' || trimmed[2] == '/') &&
		((trimmed[0] >= 'A' && trimmed[0] <= 'Z') || (trimmed[0] >= 'a' && trimmed[0] <= 'z')) {
		return true
	}

	clean := filepath.Clean(trimmed)
	if clean == "/" || clean == `\` || clean == "." || clean == ".." {
		return true
	}
	if filepath.Dir(clean) == clean {
		return true
	}

	absTarget, err := filepath.Abs(clean)
	if err == nil {
		if filepath.Dir(absTarget) == absTarget {
			return true
		}
		if home, hErr := os.UserHomeDir(); hErr == nil && home != "" {
			if absHome, ahErr := filepath.Abs(filepath.Clean(home)); ahErr == nil {
				if runtime.GOOS == "windows" {
					if strings.EqualFold(absTarget, absHome) {
						return true
					}
				} else if absTarget == absHome {
					return true
				}
			}
			if hInfo, hStErr := os.Stat(home); hStErr == nil {
				if tInfo, tStErr := os.Stat(absTarget); tStErr == nil && os.SameFile(hInfo, tInfo) {
					return true
				}
			}
		}
	}
	return false
}

func resolveUploadDir(dir string) (string, error) {
	trimmed := strings.TrimSpace(dir)
	if trimmed == "__DRIVES__" {
		return "", errors.New("cannot upload directly to drive list; select a drive or folder first")
	}
	if trimmed == "" || trimmed == "__DESKTOP__" {
		home, err := os.UserHomeDir()
		if err != nil || home == "" {
			return "", errors.New("cannot resolve user home directory")
		}
		desktop := filepath.Join(home, "Desktop")
		if info, err := os.Stat(desktop); err == nil && info.IsDir() {
			return desktop, nil
		}
		return home, nil
	}
	return filepath.Clean(trimmed), nil
}

func (fs *FileSession) sendJSON(v interface{}) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	fs.sendMu.Lock()
	defer fs.sendMu.Unlock()
	if fs.dc == nil || fs.dc.ReadyState() != webrtc.DataChannelStateOpen {
		return errors.New("files datachannel not open")
	}
	return fs.dc.SendText(string(b))
}

func (fs *FileSession) sendBinary(frame []byte) error {
	fs.sendMu.Lock()
	defer fs.sendMu.Unlock()
	if fs.dc == nil || fs.dc.ReadyState() != webrtc.DataChannelStateOpen {
		return errors.New("files datachannel not open")
	}
	return fs.dc.Send(frame)
}

func (fs *FileSession) HandleMessage(isString bool, data []byte) {
	if !isString && len(data) >= 4 && string(data[0:4]) == fileChunkMagic {
		fs.handleBinaryChunk(data)
		return
	}

	var req fileControlReq
	if err := json.Unmarshal(data, &req); err != nil {
		return
	}
	switch req.Op {
	case "list":
		fs.handleList(req)
	case "mkdir":
		fs.handleMkdir(req)
	case "delete":
		fs.handleDelete(req)
	case "download":
		fs.handleDownload(req)
	case "ul_start":
		fs.handleUploadStart(req)
	case "ul_end":
		fs.handleUploadEnd(req)
	case "ul_abort":
		fs.handleUploadAbort(req)
	}
}

func (fs *FileSession) handleList(req fileControlReq) {
	res := fileListRes{
		Op:        "list_res",
		ReqID:     req.ReqID,
		Sep:       string(filepath.Separator),
		IsWindows: runtime.GOOS == "windows",
		Entries:   make([]fileListEntry, 0),
	}

	target := strings.TrimSpace(req.Path)
	if target == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			res.Error = err.Error()
			_ = fs.sendJSON(res)
			return
		}
		target = home
	}

	if runtime.GOOS == "windows" && target == "__DRIVES__" {
		res.Path = "__DRIVES__"
		res.Parent = ""
		for c := 'A'; c <= 'Z'; c++ {
			drive := fmt.Sprintf("%c:\\", c)
			if info, err := os.Stat(drive); err == nil {
				res.Entries = append(res.Entries, fileListEntry{
					Name:    fmt.Sprintf("%c:", c),
					Path:    drive,
					IsDir:   true,
					Size:    0,
					ModTime: info.ModTime().Unix(),
				})
			}
		}
		_ = fs.sendJSON(res)
		return
	}

	clean := filepath.Clean(target)
	res.Path = clean
	parent := filepath.Dir(clean)
	if parent == clean {
		if runtime.GOOS == "windows" {
			res.Parent = "__DRIVES__"
		} else {
			res.Parent = ""
		}
	} else {
		res.Parent = parent
	}

	dirEntries, err := os.ReadDir(clean)
	if err != nil {
		res.Error = err.Error()
		_ = fs.sendJSON(res)
		return
	}

	entries := make([]fileListEntry, 0, len(dirEntries))
	for _, de := range dirEntries {
		fullPath := filepath.Join(clean, de.Name())
		isDir := de.IsDir()
		var size int64
		var modTime int64
		if info, iErr := de.Info(); iErr == nil {
			modTime = info.ModTime().Unix()
			if !isDir {
				size = info.Size()
			}
			if de.Type()&os.ModeSymlink != 0 {
				if st, sErr := os.Stat(fullPath); sErr == nil {
					isDir = st.IsDir()
					if !isDir {
						size = st.Size()
					}
				}
			}
		}
		entries = append(entries, fileListEntry{
			Name:    de.Name(),
			Path:    fullPath,
			IsDir:   isDir,
			Size:    size,
			ModTime: modTime,
		})
	}

	sort.Slice(entries, func(i, j int) bool {
		if entries[i].IsDir != entries[j].IsDir {
			return entries[i].IsDir
		}
		li := strings.ToLower(entries[i].Name)
		lj := strings.ToLower(entries[j].Name)
		if li != lj {
			return li < lj
		}
		return entries[i].Name < entries[j].Name
	})

	res.Entries = entries
	_ = fs.sendJSON(res)
}

func (fs *FileSession) handleMkdir(req fileControlReq) {
	target := strings.TrimSpace(req.Path)
	if target == "" {
		_ = fs.sendJSON(map[string]interface{}{
			"op":     "mkdir_res",
			"req_id": req.ReqID,
			"ok":     false,
			"error":  "path is required",
		})
		return
	}
	if err := os.MkdirAll(filepath.Clean(target), 0o755); err != nil {
		_ = fs.sendJSON(map[string]interface{}{
			"op":     "mkdir_res",
			"req_id": req.ReqID,
			"ok":     false,
			"error":  err.Error(),
		})
		return
	}
	_ = fs.sendJSON(map[string]interface{}{
		"op":     "mkdir_res",
		"req_id": req.ReqID,
		"ok":     true,
	})
}

func (fs *FileSession) handleDelete(req fileControlReq) {
	if isProtectedDeletePath(req.Path) {
		_ = fs.sendJSON(map[string]interface{}{
			"op":     "delete_res",
			"req_id": req.ReqID,
			"ok":     false,
			"error":  "refusing to delete protected root or home path",
		})
		return
	}
	if err := os.RemoveAll(filepath.Clean(req.Path)); err != nil {
		_ = fs.sendJSON(map[string]interface{}{
			"op":     "delete_res",
			"req_id": req.ReqID,
			"ok":     false,
			"error":  err.Error(),
		})
		return
	}
	_ = fs.sendJSON(map[string]interface{}{
		"op":     "delete_res",
		"req_id": req.ReqID,
		"ok":     true,
	})
}

func (fs *FileSession) handleDownload(req fileControlReq) {
	if req.ReqID == "" || len(req.ReqID) > 255 {
		_ = fs.sendJSON(map[string]interface{}{
			"op":     "dl_end",
			"req_id": req.ReqID,
			"ok":     false,
			"error":  "invalid req_id",
		})
		return
	}

	fs.mu.Lock()
	if fs.closed {
		fs.mu.Unlock()
		return
	}
	fs.wg.Add(1)
	fs.mu.Unlock()

	go func() {
		defer fs.wg.Done()
		select {
		case fs.dlSem <- struct{}{}:
			defer func() { <-fs.dlSem }()
		case <-fs.ctx.Done():
			return
		}

		f, err := os.Open(filepath.Clean(req.Path))
		if err != nil {
			_ = fs.sendJSON(map[string]interface{}{
				"op":     "dl_end",
				"req_id": req.ReqID,
				"ok":     false,
				"error":  err.Error(),
			})
			return
		}
		defer f.Close()

		info, err := f.Stat()
		if err != nil {
			_ = fs.sendJSON(map[string]interface{}{
				"op":     "dl_end",
				"req_id": req.ReqID,
				"ok":     false,
				"error":  err.Error(),
			})
			return
		}
		if info.IsDir() {
			_ = fs.sendJSON(map[string]interface{}{
				"op":     "dl_end",
				"req_id": req.ReqID,
				"ok":     false,
				"error":  "cannot download a directory",
			})
			return
		}

		if err := fs.sendJSON(map[string]interface{}{
			"op":     "dl_start",
			"req_id": req.ReqID,
			"name":   info.Name(),
			"size":   info.Size(),
		}); err != nil {
			return
		}

		buf := make([]byte, fileMaxChunkPayload)
		for {
			select {
			case <-fs.ctx.Done():
				return
			default:
			}

			n, readErr := f.Read(buf)
			if n > 0 {
				for fs.dc.BufferedAmount() > fileMaxBufferedAmount {
					select {
					case <-fs.ctx.Done():
						return
					case <-time.After(5 * time.Millisecond):
					}
					if fs.dc.ReadyState() != webrtc.DataChannelStateOpen {
						return
					}
				}
				frame, encErr := encodeFileChunk(req.ReqID, buf[:n])
				if encErr != nil {
					_ = fs.sendJSON(map[string]interface{}{
						"op":     "dl_end",
						"req_id": req.ReqID,
						"ok":     false,
						"error":  encErr.Error(),
					})
					return
				}
				if sendErr := fs.sendBinary(frame); sendErr != nil {
					return
				}
			}

			if readErr == io.EOF {
				_ = fs.sendJSON(map[string]interface{}{
					"op":     "dl_end",
					"req_id": req.ReqID,
					"ok":     true,
				})
				return
			}
			if readErr != nil {
				_ = fs.sendJSON(map[string]interface{}{
					"op":     "dl_end",
					"req_id": req.ReqID,
					"ok":     false,
					"error":  readErr.Error(),
				})
				return
			}
		}
	}()
}

func (fs *FileSession) handleUploadStart(req fileControlReq) {
	if req.ReqID == "" || len(req.ReqID) > 255 {
		_ = fs.sendJSON(map[string]interface{}{
			"op":     "ul_done",
			"req_id": req.ReqID,
			"ok":     false,
			"error":  "invalid req_id",
		})
		return
	}

	safeName, err := sanitizeUploadFilename(req.Name)
	if err != nil {
		_ = fs.sendJSON(map[string]interface{}{
			"op":     "ul_done",
			"req_id": req.ReqID,
			"ok":     false,
			"error":  err.Error(),
		})
		return
	}

	dir, err := resolveUploadDir(req.Dir)
	if err != nil {
		_ = fs.sendJSON(map[string]interface{}{
			"op":     "ul_done",
			"req_id": req.ReqID,
			"ok":     false,
			"error":  err.Error(),
		})
		return
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		_ = fs.sendJSON(map[string]interface{}{
			"op":     "ul_done",
			"req_id": req.ReqID,
			"ok":     false,
			"error":  err.Error(),
		})
		return
	}

	targetPath := filepath.Join(dir, safeName)

	// Guard upload concurrency & close any duplicate req_id BEFORE creating the new temp file.
	fs.mu.Lock()
	if fs.closed {
		fs.mu.Unlock()
		return
	}
	if old, exists := fs.uploads[req.ReqID]; exists {
		_ = old.file.Close()
		_ = os.Remove(old.tmpPath)
		delete(fs.uploads, req.ReqID)
	}
	if len(fs.uploads) >= 16 {
		fs.mu.Unlock()
		_ = fs.sendJSON(map[string]interface{}{
			"op":     "ul_done",
			"req_id": req.ReqID,
			"ok":     false,
			"error":  "too many concurrent uploads (max 16)",
		})
		return
	}
	fs.mu.Unlock()

	f, err := os.CreateTemp(dir, safeName+".cfpart.*")
	if err != nil {
		_ = fs.sendJSON(map[string]interface{}{
			"op":     "ul_done",
			"req_id": req.ReqID,
			"ok":     false,
			"error":  err.Error(),
		})
		return
	}
	tmpPath := f.Name()

	fs.mu.Lock()
	if fs.closed {
		fs.mu.Unlock()
		_ = f.Close()
		_ = os.Remove(tmpPath)
		return
	}
	if old, exists := fs.uploads[req.ReqID]; exists {
		_ = old.file.Close()
		_ = os.Remove(old.tmpPath)
	}
	fs.uploads[req.ReqID] = &activeUpload{
		reqID:      req.ReqID,
		targetPath: targetPath,
		tmpPath:    tmpPath,
		file:       f,
	}
	fs.mu.Unlock()
}

func (fs *FileSession) handleBinaryChunk(data []byte) {
	reqID, payload, ok := decodeFileChunk(data)
	if !ok {
		return
	}

	fs.mu.Lock()
	up, exists := fs.uploads[reqID]
	if !exists || up.err != nil {
		fs.mu.Unlock()
		return
	}
	n, err := up.file.Write(payload)
	if err != nil {
		up.err = err
	} else {
		up.written += int64(n)
	}
	fs.mu.Unlock()
}

func (fs *FileSession) handleUploadEnd(req fileControlReq) {
	fs.mu.Lock()
	up, exists := fs.uploads[req.ReqID]
	if exists {
		delete(fs.uploads, req.ReqID)
	}
	fs.mu.Unlock()

	if !exists {
		_ = fs.sendJSON(map[string]interface{}{
			"op":     "ul_done",
			"req_id": req.ReqID,
			"ok":     false,
			"error":  "upload session not found",
		})
		return
	}

	closeErr := up.file.Close()
	if up.err != nil {
		_ = os.Remove(up.tmpPath)
		_ = fs.sendJSON(map[string]interface{}{
			"op":     "ul_done",
			"req_id": req.ReqID,
			"ok":     false,
			"error":  up.err.Error(),
		})
		return
	}
	if closeErr != nil {
		_ = os.Remove(up.tmpPath)
		_ = fs.sendJSON(map[string]interface{}{
			"op":     "ul_done",
			"req_id": req.ReqID,
			"ok":     false,
			"error":  closeErr.Error(),
		})
		return
	}

	if err := os.Rename(up.tmpPath, up.targetPath); err != nil {
		_ = os.Remove(up.tmpPath)
		_ = fs.sendJSON(map[string]interface{}{
			"op":     "ul_done",
			"req_id": req.ReqID,
			"ok":     false,
			"error":  err.Error(),
		})
		return
	}

	_ = fs.sendJSON(map[string]interface{}{
		"op":     "ul_done",
		"req_id": req.ReqID,
		"ok":     true,
		"path":   up.targetPath,
	})
}

func (fs *FileSession) handleUploadAbort(req fileControlReq) {
	fs.mu.Lock()
	up, exists := fs.uploads[req.ReqID]
	if exists {
		delete(fs.uploads, req.ReqID)
	}
	fs.mu.Unlock()
	if exists {
		_ = up.file.Close()
		_ = os.Remove(up.tmpPath)
	}
}

func (fs *FileSession) Close() {
	fs.mu.Lock()
	if fs.closed {
		fs.mu.Unlock()
		return
	}
	fs.closed = true
	pending := make([]*activeUpload, 0, len(fs.uploads))
	for id, up := range fs.uploads {
		delete(fs.uploads, id)
		pending = append(pending, up)
	}
	fs.mu.Unlock()

	fs.cancel()
	fs.wg.Wait()

	for _, up := range pending {
		if up.file != nil {
			_ = up.file.Close()
		}
		if err := os.Remove(up.tmpPath); err == nil {
			log.Printf("[Files] Cleaned up incomplete temp upload: %s", up.tmpPath)
		}
	}
}
