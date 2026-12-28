package main

import (
	"encoding/json"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"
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

func isLoopbackRequest(r *http.Request) bool {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// StartLANFingerprintServer exposes a tiny LAN-only /_rc_lan_ping endpoint so browsers
// and ssh-proxy can verify in <200ms that they are truly on the same LAN as this exact device
// (preventing false positives under ISP CGNAT, and bypassing HTTPS Mixed Content via loopback /_rc_lan_probe).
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
	setCORS := func(w http.ResponseWriter) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "GET, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "*")
		w.Header().Set("Access-Control-Allow-Private-Network", "true")
	}

	mux.HandleFunc("/_rc_lan_ping", func(w http.ResponseWriter, r *http.Request) {
		setCORS(w)
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]interface{}{
			"ok":        true,
			"device_id": deviceID,
			"hostname":  host,
			"lan_ips":   DetectAllLANIPs(),
			"version":   AgentVersion,
		})
	})

	// Loopback-only LAN prober: called from https://remote.b1uegrey.xyz via http://127.0.0.1:18799/_rc_lan_probe
	// (exempt from HTTPS Mixed Content and Clash/VPN proxies) to verify which peer devices are physically on this LAN.
	mux.HandleFunc("/_rc_lan_probe", func(w http.ResponseWriter, r *http.Request) {
		setCORS(w)
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if !isLoopbackRequest(r) {
			http.Error(w, "loopback only", http.StatusForbidden)
			return
		}
		rawTargets := strings.TrimSpace(r.URL.Query().Get("targets"))
		reachable := make(map[string]map[string]interface{})
		reachable[deviceID] = map[string]interface{}{
			"ip":     "127.0.0.1",
			"port":   GetLANServerPort(),
			"rtt_ms": 0,
			"self":   true,
		}

		if rawTargets != "" {
			var wg sync.WaitGroup
			var mu sync.Mutex
			client := &http.Client{
				Timeout: 400 * time.Millisecond,
				Transport: &http.Transport{
					Proxy: nil, // Direct LAN only, never route through HTTP_PROXY/Clash
				},
			}
			for _, t := range strings.Split(rawTargets, ",") {
				t = strings.TrimSpace(t)
				if t == "" {
					continue
				}
				h, p, err := net.SplitHostPort(t)
				if err != nil {
					continue
				}
				ip := net.ParseIP(h)
				if ip == nil || (!ip.IsPrivate() && !ip.IsLoopback()) {
					continue
				}
				wg.Add(1)
				go func(targetIP, targetPort string) {
					defer wg.Done()
					start := time.Now()
					resp, err := client.Get(fmt.Sprintf("http://%s:%s/_rc_lan_ping", targetIP, targetPort))
					if err != nil {
						return
					}
					defer resp.Body.Close()
					var info struct {
						OK       bool   `json:"ok"`
						DeviceID string `json:"device_id"`
					}
					if err := json.NewDecoder(resp.Body).Decode(&info); err == nil && info.OK && info.DeviceID != "" {
						rtt := int(time.Since(start).Milliseconds())
						mu.Lock()
						if _, exists := reachable[info.DeviceID]; !exists {
							reachable[info.DeviceID] = map[string]interface{}{
								"ip":     targetIP,
								"port":   targetPort,
								"rtt_ms": rtt,
							}
						}
						mu.Unlock()
					}
				}(h, p)
			}
			wg.Wait()
		}

		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]interface{}{
			"ok":             true,
			"self_device_id": deviceID,
			"reachable":      reachable,
		})
	})

	log.Printf("[LAN] Fingerprint server listening on :%d", GetLANServerPort())
	go func() {
		_ = http.Serve(ln, mux)
	}()
}
