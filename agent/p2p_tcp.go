package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
	"github.com/pion/webrtc/v4"
)

// attachAgentTCPDataChannel bridges an incoming WebRTC P2P DataChannel ("tcp:<host>:<port>")
// directly to a local TCP service on the target device (FRP XTCP-style zero-relay P2P!).
func (ps *PeerSession) attachAgentTCPDataChannel(dc *webrtc.DataChannel, label string, forceLocalhost bool) {
	rest := strings.TrimPrefix(label, "tcp:")
	host := "127.0.0.1"
	port := 22
	if h, pStr, err := net.SplitHostPort(rest); err == nil {
		if h != "" {
			host = h
		}
		if p, err := strconv.Atoi(pStr); err == nil && p > 0 && p <= 65535 {
			port = p
		}
	} else if p, err := strconv.Atoi(rest); err == nil && p > 0 && p <= 65535 {
		port = p
	}
	if forceLocalhost {
		host = "127.0.0.1"
	}

	addr := net.JoinHostPort(host, strconv.Itoa(port))
	var connMu sync.Mutex
	var tcpConn net.Conn
	var pending [][]byte
	var flushing bool
	var closed bool
	closedCh := make(chan struct{})
	var closeOnce sync.Once

	markClosed := func() {
		closeOnce.Do(func() { close(closedCh) })
		connMu.Lock()
		closed = true
		c := tcpConn
		tcpConn = nil
		pending = nil
		connMu.Unlock()
		if c != nil {
			_ = c.Close()
		}
	}

	dc.OnOpen(func() {
		c, err := net.DialTimeout("tcp", addr, 5*time.Second)
		if err != nil {
			log.Printf("[P2P-XTCP] Agent dial local %s failed: %v", addr, err)
			markClosed()
			_ = dc.Close()
			return
		}

		connMu.Lock()
		if closed {
			connMu.Unlock()
			_ = c.Close()
			return
		}
		tcpConn = c
		flushing = true
		connMu.Unlock()

		// Flush any early DataChannel packets that arrived while net.DialTimeout was in flight
		for {
			connMu.Lock()
			if closed {
				pending = nil
				flushing = false
				connMu.Unlock()
				_ = c.Close()
				return
			}
			if len(pending) == 0 {
				flushing = false
				connMu.Unlock()
				break
			}
			batch := pending
			pending = nil
			connMu.Unlock()
			for _, chunk := range batch {
				_ = c.SetWriteDeadline(time.Now().Add(15 * time.Second))
				if _, wErr := c.Write(chunk); wErr != nil {
					markClosed()
					_ = dc.Close()
					return
				}
			}
		}

		log.Printf("[P2P-XTCP] Agent P2P direct bridge opened -> %s", addr)

		go func() {
			defer func() {
				markClosed()
				_ = dc.Close()
			}()
			buf := make([]byte, 16384)
			for {
				// Backpressure to avoid overflowing SCTP send queue; exit immediately on close
				for dc.BufferedAmount() > 1024*1024 {
					if dc.ReadyState() != webrtc.DataChannelStateOpen {
						return
					}
					select {
					case <-closedCh:
						return
					case <-time.After(5 * time.Millisecond):
					}
				}
				n, rErr := c.Read(buf)
				if n > 0 {
					if sErr := dc.Send(buf[:n]); sErr != nil {
						return
					}
				}
				if rErr != nil {
					return
				}
			}
		}()
	})

	dc.OnMessage(func(msg webrtc.DataChannelMessage) {
		if len(msg.Data) == 0 {
			return
		}
		connMu.Lock()
		if closed {
			connMu.Unlock()
			return
		}
		if tcpConn == nil || flushing {
			if len(pending) < 512 {
				pending = append(pending, append([]byte(nil), msg.Data...))
			}
			connMu.Unlock()
			return
		}
		c := tcpConn
		connMu.Unlock()

		_ = c.SetWriteDeadline(time.Now().Add(15 * time.Second))
		if _, wErr := c.Write(msg.Data); wErr != nil {
			markClosed()
			_ = dc.Close()
		}
	})

	dc.OnClose(func() {
		markClosed()
	})
}

// BridgeConnOverP2PXTCP attempts a direct WebRTC P2P UDP/SCTP tunnel (STUN hole-punching + IPv6 direct,
// NO TURN relay) to target device's local_host:local_port, bypassing ECS bandwidth limits completely!
// Returns nil only after the session finishes cleanly; returns an error within ~3.5s if P2P cannot punch through,
// allowing the caller to fall back seamlessly to the 20ms direct domestic ECS relay.
func BridgeConnOverP2PXTCP(
	clientConn net.Conn,
	directTLSBase, tlsPin, directWSBase, fallbackWSBase, clientToken string,
	iceServers []ICEServerJSON,
	remoteHost string,
	remotePort int,
) error {
	if clientToken == "" || (directTLSBase == "" && directWSBase == "" && fallbackWSBase == "") {
		return errors.New("p2p signaling unavailable")
	}

	wsConn, err := dialClientSignaling(directTLSBase, tlsPin, directWSBase, fallbackWSBase, clientToken)
	if err != nil {
		return fmt.Errorf("p2p signaling dial failed: %w", err)
	}
	defer wsConn.Close()

	// Use ONLY STUN servers (strip TURN relay URLs) so Tier 2 guarantees genuine direct P2P hole-punching
	var stunOnly []webrtc.ICEServer
	seenSTUN := map[string]bool{}
	addSTUN := func(u string) {
		if u != "" && !seenSTUN[u] {
			seenSTUN[u] = true
			stunOnly = append(stunOnly, webrtc.ICEServer{URLs: []string{u}})
		}
	}
	// Prefer our own 20ms domestic ECS STUN (:3478) derived from directTLSBase / directWSBase!
	for _, base := range []string{directTLSBase, directWSBase} {
		if base != "" {
			if u, err := url.Parse(base); err == nil && u.Hostname() != "" {
				addSTUN("stun:" + u.Hostname() + ":3478")
			}
		}
	}
	for _, s := range iceServers {
		for _, u := range s.URLs {
			if strings.HasPrefix(strings.ToLower(u), "stun:") {
				addSTUN(u)
			}
		}
	}
	addSTUN("stun:stun.miwifi.com:3478")
	addSTUN("stun:stun.qq.com:3478")

	pc, err := webrtc.NewPeerConnection(webrtc.Configuration{ICEServers: stunOnly})
	if err != nil {
		return err
	}
	defer pc.Close()

	if remoteHost == "" {
		remoteHost = "127.0.0.1"
	}
	ordered := true
	label := fmt.Sprintf("tcp:%s:%d", remoteHost, remotePort)
	dc, err := pc.CreateDataChannel(label, &webrtc.DataChannelInit{Ordered: &ordered})
	if err != nil {
		return err
	}

	var wsMu sync.Mutex
	sendSig := func(t string, payload interface{}) {
		raw, _ := json.Marshal(payload)
		wsMu.Lock()
		_ = wsConn.SetWriteDeadline(time.Now().Add(8 * time.Second))
		_ = wsConn.WriteJSON(SignalMessage{Type: t, Payload: raw})
		wsMu.Unlock()
	}

	pc.OnICECandidate(func(c *webrtc.ICECandidate) {
		if c != nil {
			sendSig("ice", c.ToJSON())
		}
	})

	openedCh := make(chan struct{})
	closedCh := make(chan struct{})
	var openOnce, closeOnce sync.Once
	var established atomic.Bool

	dc.OnOpen(func() {
		openOnce.Do(func() { close(openedCh) })
	})
	dc.OnClose(func() {
		closeOnce.Do(func() { close(closedCh) })
	})
	dc.OnMessage(func(msg webrtc.DataChannelMessage) {
		// Never write into clientConn until P2P has won the select and established=true,
		// preventing late/stale frames from corrupting a Tier-3 WSS fallback on timeout.
		if !established.Load() {
			return
		}
		if len(msg.Data) > 0 {
			_ = clientConn.SetWriteDeadline(time.Now().Add(15 * time.Second))
			if _, wErr := clientConn.Write(msg.Data); wErr != nil {
				closeOnce.Do(func() { close(closedCh) })
			}
		}
	})

	sigErrCh := make(chan error, 1)
	go func() {
		for {
			var msg SignalMessage
			if err := wsConn.ReadJSON(&msg); err != nil {
				sigErrCh <- err
				return
			}
			switch msg.Type {
			case "peer_ready":
				offer, err := pc.CreateOffer(nil)
				if err != nil {
					sigErrCh <- err
					return
				}
				if err := pc.SetLocalDescription(offer); err != nil {
					sigErrCh <- err
					return
				}
				sendSig("offer", offer)
			case "answer":
				var ans webrtc.SessionDescription
				if json.Unmarshal(msg.Payload, &ans) == nil {
					_ = pc.SetRemoteDescription(ans)
				}
			case "ice":
				var cand webrtc.ICECandidateInit
				if json.Unmarshal(msg.Payload, &cand) == nil {
					_ = pc.AddICECandidate(cand)
				}
			case "error":
				sigErrCh <- errors.New(msg.Error)
				return
			}
		}
	}()

	// Wait up to 3.5 seconds for direct P2P hole-punching
	select {
	case <-openedCh:
		established.Store(true)
		log.Printf("[P2P-XTCP] Direct P2P tunnel established -> %s:%d (zero ECS bandwidth!)", remoteHost, remotePort)
	case err := <-sigErrCh:
		return fmt.Errorf("p2p signal error: %w", err)
	case <-time.After(3500 * time.Millisecond):
		return errors.New("p2p hole-punch timeout (symmetric NAT)")
	}

	// IMPORTANT: Keep signaling wsConn alive (with heartbeat pings) while P2P DataChannel runs!
	// Closing wsConn early causes the relay to send `session_end` to the remote Agent, which tears down the PeerSession.
	stopPing := make(chan struct{})
	defer close(stopPing)
	go func() {
		tk := time.NewTicker(25 * time.Second)
		defer tk.Stop()
		for {
			select {
			case <-tk.C:
				wsMu.Lock()
				_ = wsConn.SetWriteDeadline(time.Now().Add(8 * time.Second))
				err := wsConn.WriteMessage(websocket.PingMessage, nil)
				wsMu.Unlock()
				if err != nil {
					return
				}
			case <-stopPing:
				return
			}
		}
	}()

	// Pump local TCP <-> P2P DataChannel directly (zero ECS bandwidth!)
	go func() {
		buf := make([]byte, 16384)
		for {
			for dc.BufferedAmount() > 1024*1024 {
				if dc.ReadyState() != webrtc.DataChannelStateOpen {
					closeOnce.Do(func() { close(closedCh) })
					return
				}
				select {
				case <-closedCh:
					return
				case <-time.After(5 * time.Millisecond):
				}
			}
			n, rErr := clientConn.Read(buf)
			if n > 0 {
				if sErr := dc.Send(buf[:n]); sErr != nil {
					break
				}
			}
			if rErr != nil {
				if rErr != io.EOF {
					log.Printf("[P2P-XTCP] local read ended: %v", rErr)
				}
				break
			}
		}
		_ = dc.Close()
		closeOnce.Do(func() { close(closedCh) })
	}()

	<-closedCh
	return nil
}

func dialClientSignaling(directTLSBase, tlsPin, directBase, fallbackBase, token string) (*websocket.Conn, error) {
	type cand struct {
		base   string
		direct bool
		pin    string
	}
	var candidates []cand
	if directTLSBase != "" && tlsPin != "" {
		candidates = append(candidates, cand{directTLSBase, true, tlsPin})
	}
	if directBase != "" {
		candidates = append(candidates, cand{directBase, true, ""})
	}
	if fallbackBase != "" && fallbackBase != directBase && fallbackBase != directTLSBase {
		candidates = append(candidates, cand{fallbackBase, false, ""})
	}
	var lastErr error
	for _, c := range candidates {
		u, err := url.Parse(strings.TrimRight(c.base, "/"))
		if err != nil {
			lastErr = err
			continue
		}
		if !strings.HasSuffix(u.Path, "/ws/client") && !strings.Contains(u.Path, "/edge-ws/client") {
			u.Path = strings.TrimRight(u.Path, "/") + "/ws/client"
		}
		q := u.Query()
		q.Set("token", token)
		u.RawQuery = q.Encode()

		var dialer websocket.Dialer
		if c.direct && c.pin != "" && strings.EqualFold(u.Scheme, "wss") {
			d, err := NewPinnedDirectWSDialer(c.pin, 4*time.Second)
			if err != nil {
				lastErr = err
				continue
			}
			dialer = d
		} else {
			dialer = websocket.Dialer{HandshakeTimeout: 4 * time.Second}
			if !c.direct {
				dialer.Proxy = http.ProxyFromEnvironment
			}
		}
		conn, _, err := dialer.Dial(u.String(), nil)
		if err == nil {
			return conn, nil
		}
		lastErr = err
	}
	if lastErr == nil {
		lastErr = errors.New("no signaling URL")
	}
	return nil, lastErr
}
