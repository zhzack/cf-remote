package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"path"
	"strconv"
	"strings"
	"time"
)

const (
	maxSyncTransferBytes = 512 << 20  // 512 MB single-file stream cap
	syncChunkSize        = 192 * 1024 // 192 KB raw (~256 KB base64) per WS RPC chunk
	syncChunkRPCTimeout  = 30 * time.Second
)

func decodeSyncRelHeader(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", errors.New("missing X-Sync-Rel header")
	}
	b, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(raw, "="))
	if err != nil {
		return "", errors.New("invalid X-Sync-Rel base64url encoding")
	}
	rel := string(b)
	if rel == "" || strings.ContainsRune(rel, 0) {
		return "", errors.New("invalid X-Sync-Rel path")
	}
	norm := strings.ReplaceAll(rel, "\\", "/")
	if strings.HasPrefix(norm, "/") {
		return "", errors.New("absolute X-Sync-Rel path not allowed")
	}
	cleaned := path.Clean(norm)
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") {
		return "", errors.New("path traversal in X-Sync-Rel not allowed")
	}
	return rel, nil
}

func checkSyncChunkAck(ackRaw json.RawMessage) error {
	if len(ackRaw) == 0 {
		return nil
	}
	var ack struct {
		OK    *bool  `json:"ok,omitempty"`
		Error string `json:"error,omitempty"`
	}
	if err := json.Unmarshal(ackRaw, &ack); err != nil {
		return nil
	}
	if ack.Error != "" {
		return errors.New(ack.Error)
	}
	if ack.OK != nil && !*ack.OK {
		return errors.New("destination agent rejected sync chunk")
	}
	return nil
}

func writeSyncJSONError(w http.ResponseWriter, status int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]interface{}{
		"ok":    false,
		"error": msg,
	})
}

func mapSyncRPCError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, ErrDeviceOffline):
		writeSyncJSONError(w, http.StatusNotFound, "destination device offline")
	case errors.Is(err, context.DeadlineExceeded):
		writeSyncJSONError(w, http.StatusGatewayTimeout, "destination agent ack timeout")
	default:
		writeSyncJSONError(w, http.StatusBadGateway, err.Error())
	}
}

func handleSyncTransfer(w http.ResponseWriter, r *http.Request, hub *Hub, relaySecret string) {
	if r.Method != http.MethodPost {
		writeSyncJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}

	relayToken := r.Header.Get("X-Sync-Relay-Token")
	claims, err := VerifySyncTransferToken(relayToken, relaySecret)
	if err != nil {
		writeSyncJSONError(w, http.StatusUnauthorized, "unauthorized sync transfer token: "+err.Error())
		return
	}

	dstDeviceID := strings.TrimSpace(r.Header.Get("X-Dst-Device-Id"))
	if dstDeviceID == "" {
		dstDeviceID = claims.DstDeviceID
	} else if dstDeviceID != claims.DstDeviceID {
		writeSyncJSONError(w, http.StatusForbidden, "X-Dst-Device-Id mismatch with token")
		return
	}

	syncToken := strings.TrimSpace(r.Header.Get("X-Sync-Token"))
	if syncToken == "" {
		writeSyncJSONError(w, http.StatusBadRequest, "missing X-Sync-Token header")
		return
	}

	rel, err := decodeSyncRelHeader(r.Header.Get("X-Sync-Rel"))
	if err != nil {
		writeSyncJSONError(w, http.StatusBadRequest, err.Error())
		return
	}

	action := strings.ToLower(strings.TrimSpace(r.Header.Get("X-Sync-Action")))
	if action == "" {
		action = "copy"
	}
	if action != "copy" && action != "delete" {
		writeSyncJSONError(w, http.StatusBadRequest, "invalid X-Sync-Action (expected copy or delete)")
		return
	}

	var mtime int64
	if mtimeStr := strings.TrimSpace(r.Header.Get("X-Sync-Mtime")); mtimeStr != "" {
		v, err := strconv.ParseInt(mtimeStr, 10, 64)
		if err != nil {
			writeSyncJSONError(w, http.StatusBadRequest, "invalid X-Sync-Mtime")
			return
		}
		mtime = v
	}

	if !hub.IsAgentOnline(dstDeviceID) {
		writeSyncJSONError(w, http.StatusNotFound, "destination device offline")
		return
	}

	transferID := randomID("sxf_")

	sendChunk := func(seq int, eof bool, data []byte) error {
		var dataB64 string
		if len(data) > 0 {
			dataB64 = base64.StdEncoding.EncodeToString(data)
		}
		payload, err := json.Marshal(map[string]interface{}{
			"sync_token":  syncToken,
			"transfer_id": transferID,
			"rel":         rel,
			"action":      action,
			"mtime":       mtime,
			"seq":         seq,
			"eof":         eof,
			"data_b64":    dataB64,
		})
		if err != nil {
			return err
		}
		chunkCtx, cancel := context.WithTimeout(r.Context(), syncChunkRPCTimeout)
		defer cancel()

		ackRaw, err := hub.CallAgentRPC(chunkCtx, dstDeviceID, "sync_file_recv", payload)
		if err != nil {
			return err
		}
		return checkSyncChunkAck(ackRaw)
	}

	if action == "delete" {
		if err := sendChunk(0, true, nil); err != nil {
			mapSyncRPCError(w, err)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]interface{}{
			"ok":    true,
			"bytes": int64(0),
		})
		return
	}

	// Stream body in 192 KB chunks with 512 MB cap and per-chunk backpressure via sync_file_ack
	r.Body = http.MaxBytesReader(w, r.Body, maxSyncTransferBytes)
	buf := make([]byte, syncChunkSize)
	var totalBytes int64
	seq := 0

	for {
		n, readErr := io.ReadFull(r.Body, buf)
		if readErr == nil {
			if err := sendChunk(seq, false, buf[:n]); err != nil {
				mapSyncRPCError(w, err)
				return
			}
			totalBytes += int64(n)
			seq++
			continue
		}

		if readErr == io.ErrUnexpectedEOF {
			if err := sendChunk(seq, true, buf[:n]); err != nil {
				mapSyncRPCError(w, err)
				return
			}
			totalBytes += int64(n)
			break
		}

		if readErr == io.EOF {
			if err := sendChunk(seq, true, nil); err != nil {
				mapSyncRPCError(w, err)
				return
			}
			break
		}

		var maxBytesErr *http.MaxBytesError
		if errors.As(readErr, &maxBytesErr) {
			writeSyncJSONError(w, http.StatusRequestEntityTooLarge, "file exceeds 512 MB transfer limit")
			return
		}
		writeSyncJSONError(w, http.StatusBadRequest, "failed reading transfer stream: "+readErr.Error())
		return
	}

	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]interface{}{
		"ok":    true,
		"bytes": totalBytes,
	})
}
