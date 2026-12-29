package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/gorilla/websocket"
	"github.com/pion/webrtc/v4"
)

type webRDPParams struct {
	DeviceID    string `json:"device_id"`
	RDPPort     int    `json:"rdp_port"`
	Username    string `json:"username"`
	Password    string `json:"password"`
	Domain      string `json:"domain"`
	Width       int    `json:"width"`
	Height      int    `json:"height"`
	DPI         int    `json:"dpi"`
	Security    string `json:"security"`
	ColorDepth  int    `json:"color_depth"`
	EnableAudio *bool  `json:"enable_audio,omitempty"`
}

func isGuacdAvailable(addr string) bool {
	if strings.TrimSpace(addr) == "" {
		return false
	}
	c, err := net.DialTimeout("tcp", addr, 400*time.Millisecond)
	if err != nil {
		return false
	}
	_ = c.Close()
	return true
}

func formatGuacInstruction(elems ...string) string {
	var b strings.Builder
	for i, e := range elems {
		if i > 0 {
			b.WriteByte(',')
		}
		// Guacamole protocol specifies element lengths in Unicode code points (runes), not UTF-8 bytes
		b.WriteString(strconv.Itoa(utf8.RuneCountInString(e)))
		b.WriteByte('.')
		b.WriteString(e)
	}
	b.WriteByte(';')
	return b.String()
}

func readGuacInstruction(r *bufio.Reader) ([]string, error) {
	var elems []string
	for {
		lenStr, err := r.ReadString('.')
		if err != nil {
			return nil, err
		}
		lenStr = strings.TrimSpace(strings.TrimSuffix(lenStr, "."))
		nRunes, err := strconv.Atoi(lenStr)
		if err != nil || nRunes < 0 || nRunes > 4*1024*1024 {
			return nil, fmt.Errorf("invalid guac element length %q", lenStr)
		}
		var sb strings.Builder
		sb.Grow(nRunes)
		for i := 0; i < nRunes; i++ {
			ch, _, err := r.ReadRune()
			if err != nil {
				return nil, err
			}
			sb.WriteRune(ch)
		}
		elems = append(elems, sb.String())

		sep, err := r.ReadByte()
		if err != nil {
			return nil, err
		}
		if sep == ';' {
			return elems, nil
		}
		if sep != ',' {
			return nil, fmt.Errorf("unexpected guac separator %q", sep)
		}
	}
}

type guacdSession struct {
	guacdConn net.Conn
	guacdRdr  *bufio.Reader
	bridgeLn  net.Listener
	closeOnce sync.Once
}

func (s *guacdSession) Close() {
	s.closeOnce.Do(func() {
		if s.guacdConn != nil {
			_ = s.guacdConn.Close()
		}
		if s.bridgeLn != nil {
			_ = s.bridgeLn.Close()
		}
	})
}

func openGuacdRDPSession(hub *Hub, guacdAddr string, p webRDPParams) (*guacdSession, error) {
	if p.DeviceID == "" {
		return nil, errors.New("missing device_id")
	}
	if p.RDPPort <= 0 || p.RDPPort > 65535 {
		p.RDPPort = 3389
	}
	if p.Width < 320 || p.Width > 3840 {
		p.Width = 1440
	}
	if p.Height < 240 || p.Height > 2160 {
		p.Height = 900
	}
	if p.DPI < 72 || p.DPI > 300 {
		p.DPI = 96
	}
	sec := strings.ToLower(strings.TrimSpace(p.Security))
	switch sec {
	case "nla", "tls", "rdp", "any":
	default:
		sec = "any"
	}
	depth := "24"
	if p.ColorDepth == 16 || p.ColorDepth == 32 {
		depth = strconv.Itoa(p.ColorDepth)
	}

	// 1. Open ephemeral localhost bridge on ECS: guacd -> 127.0.0.1:<port> -> Agent 127.0.0.1:<rdpPort>
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("ephemeral bridge listen failed: %w", err)
	}
	bridgePort := ln.Addr().(*net.TCPAddr).Port

	go func() {
		for {
			rawConn, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				st, err := hub.OpenRawTCPStream(p.DeviceID, "127.0.0.1", p.RDPPort, c)
				if err != nil {
					log.Printf("[WebRDP] Bridge to device=%s :%d failed: %v", p.DeviceID, p.RDPPort, err)
					return
				}
				defer hub.CloseSSHTCPStream(st.StreamID, p.DeviceID)
				// RDP is client-speaks-first (X.224 Connection Request immediately on TCP connect).
				// Give existing v0.5.3 agents a brief head start so ssh_tcp_open finishes dialing 127.0.0.1:3389
				// before the first ssh_tcp_data frame arrives over the control channel.
				time.Sleep(120 * time.Millisecond)
				buf := make([]byte, 32768)
				for {
					n, rErr := c.Read(buf)
					if n > 0 {
						if sErr := hub.SendSSHTCPToAgent(st.StreamID, p.DeviceID, buf[:n]); sErr != nil {
							return
						}
					}
					if rErr != nil {
						return
					}
				}
			}(rawConn)
		}
	}()

	// 2. Dial local guacd (127.0.0.1:4822) and run Guacamole protocol handshake
	gc, err := net.DialTimeout("tcp", guacdAddr, 5*time.Second)
	if err != nil {
		_ = ln.Close()
		return nil, fmt.Errorf("guacd unavailable (%s): %w", guacdAddr, err)
	}
	_ = gc.SetDeadline(time.Now().Add(15 * time.Second))
	rdr := bufio.NewReaderSize(gc, 64*1024)

	if _, err := io.WriteString(gc, formatGuacInstruction("select", "rdp")); err != nil {
		_ = gc.Close()
		_ = ln.Close()
		return nil, err
	}

	argsInst, err := readGuacInstruction(rdr)
	if err != nil || len(argsInst) < 1 || argsInst[0] != "args" {
		_ = gc.Close()
		_ = ln.Close()
		return nil, fmt.Errorf("guacd handshake expected args, got %v (err=%v)", argsInst, err)
	}

	// Send client capabilities
	enableAudio := true
	if p.EnableAudio != nil {
		enableAudio = *p.EnableAudio
	}
	audioCap := formatGuacInstruction("audio")
	disableAudioVal := "true"
	if enableAudio {
		audioCap = formatGuacInstruction("audio", "audio/L16")
		disableAudioVal = "false"
	}

	caps := strings.Join([]string{
		formatGuacInstruction("size", strconv.Itoa(p.Width), strconv.Itoa(p.Height), strconv.Itoa(p.DPI)),
		audioCap,
		formatGuacInstruction("video"),
		formatGuacInstruction("image", "image/png", "image/jpeg", "image/webp"),
		formatGuacInstruction("timezone", "Asia/Shanghai"),
	}, "")
	if _, err := io.WriteString(gc, caps); err != nil {
		_ = gc.Close()
		_ = ln.Close()
		return nil, err
	}

	paramMap := map[string]string{
		"hostname":                   "127.0.0.1",
		"port":                       strconv.Itoa(bridgePort),
		"username":                   p.Username,
		"password":                   p.Password,
		"domain":                     p.Domain,
		"width":                      strconv.Itoa(p.Width),
		"height":                     strconv.Itoa(p.Height),
		"dpi":                        strconv.Itoa(p.DPI),
		"security":                   sec,
		"ignore-cert":                "true",
		"resize-method":              "display-update",
		"color-depth":                depth,
		"enable-font-smoothing":      "true",
		"enable-desktop-composition": "true",
		"enable-wallpaper":           "false",
		"disable-audio":              disableAudioVal,
		"enable-menu-animations":     "false",
		"disable-bitmap-caching":     "false",
		"disable-offscreen-caching":  "false",
	}

	connectArgs := make([]string, 0, len(argsInst))
	connectArgs = append(connectArgs, "connect")
	for _, argName := range argsInst[1:] {
		if strings.HasPrefix(argName, "VERSION_") {
			connectArgs = append(connectArgs, argName)
		} else {
			connectArgs = append(connectArgs, paramMap[argName])
		}
	}
	if _, err := io.WriteString(gc, formatGuacInstruction(connectArgs...)); err != nil {
		_ = gc.Close()
		_ = ln.Close()
		return nil, err
	}

	readyInst, err := readGuacInstruction(rdr)
	if err != nil || len(readyInst) < 1 || readyInst[0] != "ready" {
		_ = gc.Close()
		_ = ln.Close()
		return nil, fmt.Errorf("guacd connect rejected: %v (err=%v)", readyInst, err)
	}

	// Clear handshake deadline for active streaming
	_ = gc.SetDeadline(time.Time{})
	log.Printf("[WebRDP] guacd session ready (%v) -> device=%s :%d (%dx%d sec=%s)",
		readyInst, p.DeviceID, p.RDPPort, p.Width, p.Height, sec)

	return &guacdSession{
		guacdConn: gc,
		guacdRdr:  rdr,
		bridgeLn:  ln,
	}, nil
}

// sendGuacChunked splits large UTF-8 text chunks safely on rune boundaries so SCTP DataChannels (<=16KB) never fail.
func sendGuacChunked(text string, maxBytes int, sendFn func(string) error) error {
	for len(text) > 0 {
		if len(text) <= maxBytes {
			return sendFn(text)
		}
		cut := maxBytes
		for cut > 0 && !utf8.RuneStart(text[cut]) {
			cut--
		}
		if cut == 0 {
			cut = maxBytes
		}
		if err := sendFn(text[:cut]); err != nil {
			return err
		}
		text = text[cut:]
	}
	return nil
}

// handleWebRDPOffer accepts a browser WebRTC SDP Offer via Cloudflare Worker and creates a direct 23ms UDP
// PeerConnection on ECS (port 49200-49350, NAT1To1IP=publicIP) bridged to local guacd:4822 -> Agent:3389.
func handleWebRDPOffer(w http.ResponseWriter, r *http.Request, hub *Hub, guacdAddr, publicIP string) {
	if r.Method != http.MethodPost {
		http.Error(w, `{"error":"method not allowed"}`, http.StatusMethodNotAllowed)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
	var req struct {
		Offer       webrtc.SessionDescription `json:"offer"`
		DeviceID    string                    `json:"device_id"`
		RDPPort     int                       `json:"rdp_port"`
		Username    string                    `json:"username"`
		Password    string                    `json:"password"`
		Domain      string                    `json:"domain"`
		Width       int                       `json:"width"`
		Height      int                       `json:"height"`
		DPI         int                       `json:"dpi"`
		Security    string                    `json:"security"`
		ColorDepth  int                       `json:"color_depth"`
		EnableAudio *bool                     `json:"enable_audio,omitempty"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, `{"error":"invalid request body"}`, http.StatusBadRequest)
		return
	}
	if req.DeviceID == "" || req.Offer.SDP == "" {
		http.Error(w, `{"error":"missing device_id or offer"}`, http.StatusBadRequest)
		return
	}
	if !isGuacdAvailable(guacdAddr) {
		http.Error(w, `{"error":"ECS guacd 服务未启动"}`, http.StatusServiceUnavailable)
		return
	}

	var se webrtc.SettingEngine
	_ = se.SetEphemeralUDPPortRange(49200, 49350)
	if strings.TrimSpace(publicIP) != "" {
		se.SetNAT1To1IPs([]string{strings.TrimSpace(publicIP)}, webrtc.ICECandidateTypeHost)
	}
	api := webrtc.NewAPI(webrtc.WithSettingEngine(se))
	pc, err := api.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		http.Error(w, fmt.Sprintf(`{"error":%q}`, err.Error()), http.StatusInternalServerError)
		return
	}

	params := webRDPParams{
		DeviceID:    req.DeviceID,
		RDPPort:     req.RDPPort,
		Username:    req.Username,
		Password:    req.Password,
		Domain:      req.Domain,
		Width:       req.Width,
		Height:      req.Height,
		DPI:         req.DPI,
		Security:    req.Security,
		ColorDepth:  req.ColorDepth,
		EnableAudio: req.EnableAudio,
	}

	// Safety timer: close PeerConnection if browser never opens DataChannel within 25s
	connectedCh := make(chan struct{}, 1)
	go func() {
		select {
		case <-connectedCh:
		case <-time.After(25 * time.Second):
			_ = pc.Close()
		}
	}()

	pc.OnDataChannel(func(dc *webrtc.DataChannel) {
		if dc.Label() != "guac" {
			return
		}
		select {
		case connectedCh <- struct{}{}:
		default:
		}

		var sessMu sync.Mutex
		var sess *guacdSession
		closedCh := make(chan struct{})
		var closeOnce sync.Once
		closeAll := func() {
			closeOnce.Do(func() {
				close(closedCh)
				sessMu.Lock()
				s := sess
				sess = nil
				sessMu.Unlock()
				if s != nil {
					s.Close()
				}
				_ = dc.Close()
				_ = pc.Close()
			})
		}

		dc.OnOpen(func() {
			s, err := openGuacdRDPSession(hub, guacdAddr, params)
			if err != nil {
				log.Printf("[WebRDP/RTC] openGuacd failed: %v", err)
				_ = dc.SendText(formatGuacInstruction("error", err.Error(), "512"))
				closeAll()
				return
			}
			sessMu.Lock()
			select {
			case <-closedCh:
				sessMu.Unlock()
				s.Close()
				return
			default:
				sess = s
				sessMu.Unlock()
			}

			// Pump guacd -> Browser DataChannel (23ms direct UDP!)
			go func() {
				defer closeAll()
				buf := make([]byte, 14000)
				for {
					for dc.BufferedAmount() > 2*1024*1024 {
						if dc.ReadyState() != webrtc.DataChannelStateOpen {
							return
						}
						select {
						case <-closedCh:
							return
						case <-time.After(5 * time.Millisecond):
						}
					}
					n, rErr := s.guacdRdr.Read(buf)
					if n > 0 {
						chunk := string(buf[:n])
						if sErr := sendGuacChunked(chunk, 14000, dc.SendText); sErr != nil {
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
			sessMu.Lock()
			s := sess
			sessMu.Unlock()
			if s == nil || len(msg.Data) == 0 {
				return
			}
			_ = s.guacdConn.SetWriteDeadline(time.Now().Add(15 * time.Second))
			if _, err := s.guacdConn.Write(msg.Data); err != nil {
				closeAll()
			}
		})

		dc.OnClose(func() {
			closeAll()
		})
	})

	pc.OnConnectionStateChange(func(st webrtc.PeerConnectionState) {
		if st == webrtc.PeerConnectionStateFailed || st == webrtc.PeerConnectionStateClosed {
			_ = pc.Close()
		}
	})

	if err := pc.SetRemoteDescription(req.Offer); err != nil {
		_ = pc.Close()
		http.Error(w, fmt.Sprintf(`{"error":%q}`, err.Error()), http.StatusBadRequest)
		return
	}
	answer, err := pc.CreateAnswer(nil)
	if err != nil {
		_ = pc.Close()
		http.Error(w, fmt.Sprintf(`{"error":%q}`, err.Error()), http.StatusInternalServerError)
		return
	}
	gatherDone := webrtc.GatheringCompletePromise(pc)
	if err := pc.SetLocalDescription(answer); err != nil {
		_ = pc.Close()
		http.Error(w, fmt.Sprintf(`{"error":%q}`, err.Error()), http.StatusInternalServerError)
		return
	}
	select {
	case <-gatherDone:
	case <-time.After(4 * time.Second):
	}

	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]interface{}{
		"ok":     true,
		"answer": pc.LocalDescription(),
	})
}

// handleWebRDPWS provides a WSS fallback for Guacamole Web RDP when client networks block all UDP.
func handleWebRDPWS(w http.ResponseWriter, r *http.Request, hub *Hub, guacdAddr, relaySecret string) {
	token := r.URL.Query().Get("token")
	ticket, err := VerifyTicket(token, relaySecret)
	if err != nil || ticket.Kind != "web_rdp" || ticket.DeviceID == "" {
		http.Error(w, "unauthorized web_rdp ticket", http.StatusUnauthorized)
		return
	}
	rdpPort := ticket.Port
	if rdpPort <= 0 || rdpPort > 65535 {
		rdpPort = 3389
	}

	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer conn.Close()
	conn.SetReadLimit(2 * 1024 * 1024)
	_ = conn.SetReadDeadline(time.Now().Add(20 * time.Second))

	// First frame from client is a JSON init config (keeps credentials out of URL query strings)
	_, initData, err := conn.ReadMessage()
	if err != nil {
		return
	}
	var initCfg webRDPParams
	if err := json.Unmarshal(initData, &initCfg); err != nil {
		_ = conn.WriteMessage(websocket.TextMessage, []byte(formatGuacInstruction("error", "invalid init payload", "512")))
		return
	}
	initCfg.DeviceID = ticket.DeviceID
	initCfg.RDPPort = rdpPort

	sess, err := openGuacdRDPSession(hub, guacdAddr, initCfg)
	if err != nil {
		_ = conn.WriteMessage(websocket.TextMessage, []byte(formatGuacInstruction("error", err.Error(), "512")))
		return
	}
	defer sess.Close()

	_ = conn.SetReadDeadline(time.Now().Add(90 * time.Second))
	conn.SetPongHandler(func(string) error {
		return conn.SetReadDeadline(time.Now().Add(90 * time.Second))
	})

	var wsMu sync.Mutex
	stopPing := make(chan struct{})
	defer close(stopPing)
	go func() {
		tk := time.NewTicker(30 * time.Second)
		defer tk.Stop()
		for {
			select {
			case <-tk.C:
				wsMu.Lock()
				_ = conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
				pErr := conn.WriteMessage(websocket.PingMessage, nil)
				wsMu.Unlock()
				if pErr != nil {
					_ = conn.Close()
					return
				}
			case <-stopPing:
				return
			}
		}
	}()

	done := make(chan struct{}, 2)
	// guacd -> WS
	go func() {
		buf := make([]byte, 32768)
		for {
			n, rErr := sess.guacdRdr.Read(buf)
			if n > 0 {
				wsMu.Lock()
				_ = conn.SetWriteDeadline(time.Now().Add(15 * time.Second))
				wErr := conn.WriteMessage(websocket.TextMessage, buf[:n])
				wsMu.Unlock()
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

	// WS -> guacd
	go func() {
		for {
			mt, data, rErr := conn.ReadMessage()
			if rErr != nil {
				break
			}
			_ = conn.SetReadDeadline(time.Now().Add(90 * time.Second))
			if (mt == websocket.TextMessage || mt == websocket.BinaryMessage) && len(data) > 0 {
				_ = sess.guacdConn.SetWriteDeadline(time.Now().Add(15 * time.Second))
				if _, wErr := sess.guacdConn.Write(data); wErr != nil {
					break
				}
			}
		}
		done <- struct{}{}
	}()

	<-done
}
