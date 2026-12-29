package main

import (
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/gorilla/websocket"
)

// NewPinnedTLSConfig builds a TLS 1.2/1.3 config with NO SNI (ServerName: "")
// and strict leaf-certificate SHA-256 pinning.
// Suppressing SNI avoids domestic ICP SNI resets on IPv4 endpoints while
// cryptographic certificate pinning prevents MITM completely.
func NewPinnedTLSConfig(pinHex string) (*tls.Config, error) {
	clean := strings.ToLower(strings.TrimSpace(strings.ReplaceAll(pinHex, ":", "")))
	if len(clean) != 64 {
		return nil, fmt.Errorf("invalid sha256 tls pin length: %d", len(clean))
	}
	expected, err := hex.DecodeString(clean)
	if err != nil {
		return nil, fmt.Errorf("invalid hex tls pin: %w", err)
	}
	return &tls.Config{
		MinVersion:         tls.VersionTLS12,
		InsecureSkipVerify: true, // Verified explicitly via VerifyConnection SHA-256 pin below
		ServerName:         "",   // Suppress TLS SNI for direct IPv4 connections
		VerifyConnection: func(cs tls.ConnectionState) error {
			if len(cs.PeerCertificates) == 0 {
				return errors.New("no peer certificate presented")
			}
			sum := sha256.Sum256(cs.PeerCertificates[0].Raw)
			if subtle.ConstantTimeCompare(sum[:], expected) != 1 {
				return fmt.Errorf("tls certificate pin mismatch: got %x", sum[:8])
			}
			return nil
		},
	}, nil
}

// NewPinnedDirectWSDialer returns a direct (no-proxy) WebSocket dialer pinned to pinHex.
func NewPinnedDirectWSDialer(pinHex string, timeout time.Duration) (websocket.Dialer, error) {
	tlsCfg, err := NewPinnedTLSConfig(pinHex)
	if err != nil {
		return websocket.Dialer{}, err
	}
	return websocket.Dialer{
		HandshakeTimeout: timeout,
		TLSClientConfig:  tlsCfg,
		Proxy:            nil,
	}, nil
}

// NewPinnedDirectHTTPClient returns a direct (no-proxy) HTTP client pinned to pinHex.
func NewPinnedDirectHTTPClient(pinHex string, timeout time.Duration) (*http.Client, error) {
	tlsCfg, err := NewPinnedTLSConfig(pinHex)
	if err != nil {
		return nil, err
	}
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.Proxy = nil
	tr.TLSClientConfig = tlsCfg
	return &http.Client{
		Transport: tr,
		Timeout:   timeout,
	}, nil
}
