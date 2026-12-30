package main

import (
	"crypto/hmac"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"time"

	"github.com/pion/turn/v3"
)

type Ticket struct {
	Kind       string      `json:"kind"` // "agent" | "client" | "ssh_tcp"
	DeviceID   string      `json:"device_id"`
	OwnerID    string      `json:"owner_id,omitempty"`
	UserID     string      `json:"user_id,omitempty"`
	SessionID  string      `json:"session_id,omitempty"`
	Name       string      `json:"name,omitempty"`
	Mode       string      `json:"mode,omitempty"` // "full" | "terminal" | "desktop" | "tcp_p2p" | "vnc_p2p" | "view"
	Port       int         `json:"port,omitempty"`
	ICEServers interface{} `json:"ice_servers,omitempty"`
	Exp        int64       `json:"exp"`
}

type SyncTransferToken struct {
	Kind        string `json:"kind"` // "sync_transfer"
	SrcDeviceID string `json:"src_device_id"`
	DstDeviceID string `json:"dst_device_id"`
	Exp         int64  `json:"exp"`
}

func verifyHMACPayload(token string, secret string) ([]byte, error) {
	parts := strings.Split(strings.TrimSpace(token), ".")
	if len(parts) != 2 {
		return nil, errors.New("invalid token format")
	}
	payloadB64, sigB64 := parts[0], parts[1]

	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(payloadB64))
	expectedSig := mac.Sum(nil)

	gotSig, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(sigB64, "="))
	if err != nil {
		return nil, errors.New("invalid signature encoding")
	}
	if !hmac.Equal(expectedSig, gotSig) {
		return nil, errors.New("invalid token signature")
	}

	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(payloadB64, "="))
	if err != nil {
		return nil, errors.New("invalid payload encoding")
	}
	return raw, nil
}

func VerifyTicket(token string, secret string) (*Ticket, error) {
	raw, err := verifyHMACPayload(token, secret)
	if err != nil {
		return nil, err
	}

	var t Ticket
	if err := json.Unmarshal(raw, &t); err != nil {
		return nil, errors.New("invalid payload json")
	}
	if t.Exp <= time.Now().Unix() {
		return nil, errors.New("token expired")
	}
	return &t, nil
}

func VerifySyncTransferToken(token string, secret string) (*SyncTransferToken, error) {
	raw, err := verifyHMACPayload(token, secret)
	if err != nil {
		return nil, err
	}

	var t SyncTransferToken
	if err := json.Unmarshal(raw, &t); err != nil {
		return nil, errors.New("invalid payload json")
	}
	if t.Kind != "sync_transfer" {
		return nil, errors.New("invalid token kind")
	}
	if t.DstDeviceID == "" {
		return nil, errors.New("missing dst_device_id")
	}
	if t.Exp <= time.Now().Unix() {
		return nil, errors.New("token expired")
	}
	return &t, nil
}

func ValidateTURNCredential(username, realm, turnSecret string) ([]byte, bool) {
	parts := strings.SplitN(username, ":", 2)
	if len(parts) != 2 {
		return nil, false
	}
	exp, err := strconv.ParseInt(parts[0], 10, 64)
	if err != nil || exp <= time.Now().Unix() {
		return nil, false
	}
	mac := hmac.New(sha1.New, []byte(turnSecret))
	mac.Write([]byte(username))
	expectedPassword := base64.StdEncoding.EncodeToString(mac.Sum(nil))
	return turn.GenerateAuthKey(username, realm, expectedPassword), true
}
