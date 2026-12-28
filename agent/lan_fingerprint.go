package main

import (
	"encoding/json"
	"log"
	"net"
	"net/http"
	"os"
	"sync"
)

var (
	lanPortMu sync.RWMutex
	lanPort   int
)

func GetLANServerPort() int {
	lanPortMu.RLock()
	defer lanPortMu.RUnlock()
	return lanPort
}

// StartLANFingerprintServer exposes a tiny LAN-only /_rc_lan_ping endpoint so browsers
// and ssh-proxy can verify in <200ms that they are truly on the same LAN as this exact device
// (preventing false positives under ISP CGNAT).
func StartLANFingerprintServer(deviceID string) {
	ln, err := net.Listen("tcp4", "0.0.0.0:18799")
	if err != nil {
		ln, err = net.Listen("tcp4", "0.0.0.0:0")
		if err != nil {
			log.Printf("[LAN] Fingerprint listener unavailable: %v", err)
			return
		}
	}
	if addr, ok := ln.Addr().(*net.TCPAddr); ok {
		lanPortMu.Lock()
		lanPort = addr.Port
		lanPortMu.Unlock()
	}

	host, _ := os.Hostname()
	mux := http.NewServeMux()
	mux.HandleFunc("/_rc_lan_ping", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "GET, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "*")
		w.Header().Set("Access-Control-Allow-Private-Network", "true")
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]interface{}{
			"ok":        true,
			"device_id": deviceID,
			"hostname":  host,
			"version":   AgentVersion,
		})
	})

	log.Printf("[LAN] Fingerprint server listening on :%d", GetLANServerPort())
	go func() {
		_ = http.Serve(ln, mux)
	}()
}
