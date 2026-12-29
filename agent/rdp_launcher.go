package main

import (
	"fmt"
	"log"
	"net"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

func allowedControlHostAndRoot() (string, string) {
	ctrlURL := "https://remote.b1uegrey.xyz"
	if cfg, err := loadConfig(getActiveConfigPath()); err == nil && strings.TrimSpace(cfg.ControlURL) != "" {
		ctrlURL = strings.TrimSpace(cfg.ControlURL)
	}
	u, err := url.Parse(ctrlURL)
	if err != nil || u.Hostname() == "" {
		return "remote.b1uegrey.xyz", "b1uegrey.xyz"
	}
	host := strings.ToLower(u.Hostname())
	parts := strings.Split(host, ".")
	root := host
	if len(parts) >= 2 {
		root = parts[len(parts)-2] + "." + parts[len(parts)-1]
	}
	return host, root
}

func validateOpenURLRelay(rawURL, controlHost, rootDomain string) error {
	if rawURL == "" {
		return nil
	}
	u, err := url.Parse(rawURL)
	if err != nil {
		return fmt.Errorf("invalid relay URL: %w", err)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "ws" && scheme != "wss" {
		return fmt.Errorf("unsupported relay URL scheme: %s", u.Scheme)
	}
	host := strings.ToLower(u.Hostname())
	if host == "" {
		return fmt.Errorf("missing relay URL host")
	}
	// Allow configured control host or any subdomain of its root domain (e.g. *.b1uegrey.xyz)
	if host == controlHost || host == rootDomain || strings.HasSuffix(host, "."+rootDomain) {
		return nil
	}
	// Allow direct domestic ECS IPv4 only when routed under the /_cf_remote path prefix
	if ip := net.ParseIP(host); ip != nil && ip.To4() != nil && !ip.IsLoopback() && !ip.IsLinkLocalUnicast() {
		if strings.HasPrefix(u.Path, "/_cf_remote") {
			return nil
		}
	}
	return fmt.Errorf("untrusted relay URL host %q (allowed: *.%s or direct IPv4 /_cf_remote)", host, rootDomain)
}

// RunOpenURL handles `remote-agent open-url "cfremote://rdp?..."` triggered by clicking
// "原生RDP" in the browser, seamlessly starting a local LAN-first or WSS-tunneled RDP session
// and launching Windows native mstsc.exe (or macOS Microsoft Remote Desktop / Screen Sharing).
func RunOpenURL(rawURI string) error {
	HideDetachedConsole()

	u, err := url.Parse(strings.TrimSpace(rawURI))
	if err != nil {
		return fmt.Errorf("invalid URI: %w", err)
	}
	action := strings.ToLower(u.Host)
	if action == "" {
		action = strings.ToLower(strings.Trim(u.Path, "/"))
	}
	q := u.Query()
	wsURL := strings.TrimSpace(q.Get("ws"))
	directWSURL := strings.TrimSpace(q.Get("direct_ws"))
	directTLSWSURL := strings.TrimSpace(q.Get("direct_tls_ws"))
	tlsPin := strings.TrimSpace(q.Get("tls_pin"))
	p2pToken := strings.TrimSpace(q.Get("p2p_token"))
	p2pDirectWS := strings.TrimSpace(q.Get("p2p_direct_ws"))
	p2pDirectTLSWS := strings.TrimSpace(q.Get("p2p_direct_tls_ws"))
	p2pWS := strings.TrimSpace(q.Get("p2p_ws"))
	deviceID := strings.TrimSpace(q.Get("device_id"))
	lanPort, _ := strconv.Atoi(q.Get("lan_port"))
	remotePort, _ := strconv.Atoi(q.Get("port"))
	username := strings.TrimSpace(q.Get("user"))

	if strings.ContainsAny(username, "\r\n\x00") {
		return fmt.Errorf("invalid username: control characters are not allowed")
	}

	controlHost, rootDomain := allowedControlHostAndRoot()
	for name, val := range map[string]string{
		"ws":                wsURL,
		"direct_ws":         directWSURL,
		"direct_tls_ws":     directTLSWSURL,
		"p2p_ws":            p2pWS,
		"p2p_direct_ws":     p2pDirectWS,
		"p2p_direct_tls_ws": p2pDirectTLSWS,
	} {
		if err := validateOpenURLRelay(val, controlHost, rootDomain); err != nil {
			return fmt.Errorf("rejected %s parameter: %w", name, err)
		}
	}

	var lanIPs []string
	if raw := strings.TrimSpace(q.Get("lan_ips")); raw != "" {
		for _, ipStr := range strings.Split(raw, ",") {
			s := strings.TrimSpace(ipStr)
			if ip := net.ParseIP(s); ip != nil && ip.IsPrivate() {
				lanIPs = append(lanIPs, ip.String())
			}
		}
	}

	if action == "vnc" {
		if remotePort <= 0 || remotePort > 65535 {
			remotePort = 5900
		}
		return launchNativeTunnel("vnc", directTLSWSURL, tlsPin, directWSURL, wsURL, p2pDirectTLSWS, p2pDirectWS, p2pWS, p2pToken, deviceID, lanIPs, lanPort, remotePort, username)
	}
	if remotePort <= 0 || remotePort > 65535 {
		remotePort = 3389
	}
	return launchNativeTunnel("rdp", directTLSWSURL, tlsPin, directWSURL, wsURL, p2pDirectTLSWS, p2pDirectWS, p2pWS, p2pToken, deviceID, lanIPs, lanPort, remotePort, username)
}

func launchNativeTunnel(proto, directTLSWSURL, tlsPin, directWSURL, wsURL, p2pDirectTLSWS, p2pDirectWS, p2pWS, p2pToken, deviceID string, lanIPs []string, lanPort, remotePort int, username string) error {
	// Tier 1: Verified same-LAN direct TCP (1ms, gigabit)
	if lanIP := probeVerifiedLAN(deviceID, lanIPs, lanPort); lanIP != "" {
		addr := net.JoinHostPort(lanIP, strconv.Itoa(remotePort))
		if c, err := net.DialTimeout("tcp", addr, 400*time.Millisecond); err == nil {
			_ = c.Close()
			log.Printf("[open-url] Tier-1 Verified same-LAN direct %s -> %s", proto, addr)
			return launchOSRemoteClient(proto, lanIP, remotePort, username, false)
		}
	}

	if directTLSWSURL == "" && directWSURL == "" && wsURL == "" {
		return fmt.Errorf("missing ws tunnel URL and device not reachable on LAN")
	}

	// Bind a free loopback port and bridge mstsc.exe -> Tier 2 (P2P XTCP) -> Tier 3 (20ms direct ECS) -> Tier 4 (Cloud WSS)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return fmt.Errorf("listen loopback failed: %w", err)
	}
	defer ln.Close()
	localPort := ln.Addr().(*net.TCPAddr).Port
	log.Printf("[open-url] Smart 4-tier tunnel listening on 127.0.0.1:%d -> %s:%d", localPort, proto, remotePort)

	stopCh := make(chan struct{})
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				select {
				case <-stopCh:
					return
				default:
					continue
				}
			}
			go func(c net.Conn) {
				defer c.Close()
				if p2pToken != "" {
					if pErr := BridgeConnOverP2PXTCP(c, p2pDirectTLSWS, tlsPin, p2pDirectWS, p2pWS, p2pToken, nil, "127.0.0.1", remotePort); pErr == nil {
						return
					} else {
						log.Printf("[open-url] Tier-2 P2P XTCP fallback (%v), using Tier-3 pinned TLS domestic ECS", pErr)
					}
				}
				bridgeDirectWSS(c, directTLSWSURL, tlsPin, directWSURL, wsURL)
			}(conn)
		}
	}()

	err = launchOSRemoteClient(proto, "127.0.0.1", localPort, username, true)
	close(stopCh)
	return err
}

func bridgeDirectWSS(clientConn net.Conn, directTLSWSURL, tlsPin, directWSURL, fallbackWSURL string) {
	wsConn, routeLabel, err := dialSSHTCPBest(directTLSWSURL, tlsPin, directWSURL, fallbackWSURL, "", 0)
	if err != nil {
		log.Printf("[open-url] WSS dial failed: %v", err)
		return
	}
	log.Printf("[open-url] %s connected", routeLabel)
	defer wsConn.Close()

	var wsWriteMu sync.Mutex
	stopKeepalive := attachWSKeepalive(wsConn, &wsWriteMu)
	defer stopKeepalive()

	done := make(chan struct{}, 2)
	go func() {
		buf := make([]byte, 32768)
		for {
			n, rErr := clientConn.Read(buf)
			if n > 0 {
				wsWriteMu.Lock()
				_ = wsConn.SetWriteDeadline(time.Now().Add(15 * time.Second))
				wErr := wsConn.WriteMessage(websocket.BinaryMessage, buf[:n])
				wsWriteMu.Unlock()
				if wErr != nil {
					break
				}
			}
			if rErr != nil {
				break
			}
		}
		done <- struct{}{}
	}()
	go func() {
		for {
			mt, data, rErr := wsConn.ReadMessage()
			if rErr != nil {
				break
			}
			_ = wsConn.SetReadDeadline(time.Now().Add(90 * time.Second))
			if mt == websocket.BinaryMessage || mt == websocket.TextMessage {
				_ = clientConn.SetWriteDeadline(time.Now().Add(15 * time.Second))
				if _, wErr := clientConn.Write(data); wErr != nil {
					break
				}
			}
		}
		done <- struct{}{}
	}()
	<-done
}

func launchOSRemoteClient(proto, host string, port int, username string, waitForExit bool) error {
	target := net.JoinHostPort(host, strconv.Itoa(port))

	if proto == "vnc" {
		if runtime.GOOS == "darwin" {
			cmd := exec.Command("open", fmt.Sprintf("vnc://%s", target))
			_ = cmd.Run()
			if waitForExit {
				// Keep tunnel alive up to 4 hours for Screen Sharing.app
				time.Sleep(4 * time.Hour)
			}
			return nil
		}
		return fmt.Errorf("connect your VNC viewer to %s", target)
	}

	// Native RDP launch
	if runtime.GOOS == "windows" {
		tmpDir := os.TempDir()
		rdpFile := filepath.Join(tmpDir, fmt.Sprintf("cfremote_%d.rdp", time.Now().UnixNano()))
		cleanUser := strings.Map(func(r rune) rune {
			if r == '\r' || r == '\n' || r == 0 {
				return -1
			}
			return r
		}, username)
		var lines []string
		lines = append(lines,
			"full address:s:"+target,
			"prompt for credentials:i:1",
			"administrative session:i:0",
			"smart sizing:i:1",
			"dynamic resolution:i:1",
			"audiomode:i:0",
			"redirectclipboard:i:1",
			"authentication level:i:2",
		)
		if cleanUser != "" {
			lines = append(lines, "username:s:"+cleanUser)
		}
		if err := os.WriteFile(rdpFile, []byte(strings.Join(lines, "\r\n")+"\r\n"), 0o600); err != nil {
			// Fallback to direct /v: argument
			cmd := exec.Command("mstsc.exe", "/v:"+target)
			if waitForExit {
				return cmd.Run()
			}
			return cmd.Start()
		}
		defer func() {
			time.Sleep(1 * time.Second)
			_ = os.Remove(rdpFile)
		}()
		cmd := exec.Command("mstsc.exe", rdpFile)
		if waitForExit {
			return cmd.Run()
		}
		if err := cmd.Start(); err != nil {
			return err
		}
		time.Sleep(3 * time.Second)
		return nil
	}

	if runtime.GOOS == "darwin" {
		rdpURL := fmt.Sprintf("rdp://full%%20address=s:%s", url.QueryEscape(target))
		_ = exec.Command("open", rdpURL).Run()
		if waitForExit {
			time.Sleep(4 * time.Hour)
		}
		return nil
	}

	// Linux fallback (xfreerdp / remmina)
	if p, err := exec.LookPath("xfreerdp"); err == nil {
		cmd := exec.Command(p, "/v:"+target, "/dynamic-resolution", "/cert:tofu")
		if waitForExit {
			return cmd.Run()
		}
		return cmd.Start()
	}
	return fmt.Errorf("connect your RDP client to %s", target)
}
