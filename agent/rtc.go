package main

import (
	"encoding/base64"
	"encoding/json"
	"log"
	"strings"
	"sync"
	"time"

	"github.com/pion/webrtc/v4"
)

type PeerSession struct {
	SessionID string
	Mode      string
	sendSig   func(SignalMessage)
	onClose   func()

	mu            sync.Mutex
	pc            *webrtc.PeerConnection
	ctrlDC        *webrtc.DataChannel
	termDC        *webrtc.DataChannel
	fileSess      *FileSession
	videoStreamer *VideoStreamer
	audioStreamer *AudioStreamer
	term          TerminalBackend
	termViaWSS    bool
	remoteDescSet bool
	pendingICE    []webrtc.ICECandidateInit
	displayIdx    int
	closed        bool
	cursorStopCh  chan struct{}

	// Prioritized non-blocking input queue: discrete actions (clicks/keys/wheel) always preempt coalesced mouse moves
	inputStopCh chan struct{}
	highInputCh chan ControlMessage
	moveInputCh chan ControlMessage
}

func (ps *PeerSession) isViewOnly() bool {
	return strings.EqualFold(strings.TrimSpace(ps.Mode), "view")
}

func (ps *PeerSession) allowsDesktop() bool {
	m := strings.ToLower(strings.TrimSpace(ps.Mode))
	return m == "" || m == "desktop" || m == "full" || m == "kvm" || m == "input" || m == "view"
}

func (ps *PeerSession) allowsTerminal() bool {
	if ps.isViewOnly() {
		return false
	}
	m := strings.ToLower(strings.TrimSpace(ps.Mode))
	return m == "" || m == "desktop" || m == "full" || m == "kvm" || m == "input" || m == "terminal" || m == "ssh"
}

func (ps *PeerSession) allowsTCPTunnel() bool {
	if ps.isViewOnly() {
		return false
	}
	m := strings.ToLower(strings.TrimSpace(ps.Mode))
	return m == "tcp_p2p" || m == "vnc_p2p"
}

func (ps *PeerSession) allowsFiles() bool {
	if ps.isViewOnly() {
		return false
	}
	m := strings.ToLower(strings.TrimSpace(ps.Mode))
	return m == "" || m == "desktop" || m == "full" || m == "kvm" || m == "input" || m == "terminal" || m == "ssh" || m == "files"
}

func NewPeerSession(sessionID, mode string, iceServers []ICEServerJSON, sendSig func(SignalMessage), onClose func()) (*PeerSession, error) {
	rtcICE := make([]webrtc.ICEServer, 0, len(iceServers)+1)
	for _, s := range iceServers {
		rtcICE = append(rtcICE, webrtc.ICEServer{
			URLs:           s.URLs,
			Username:       s.Username,
			Credential:     s.Credential,
			CredentialType: webrtc.ICECredentialTypePassword,
		})
	}
	if len(rtcICE) == 0 {
		rtcICE = append(rtcICE, webrtc.ICEServer{
			URLs: []string{"stun:stun.miwifi.com:3478", "stun:stun.l.google.com:19302"},
		})
	}

	pc, err := webrtc.NewPeerConnection(webrtc.Configuration{
		ICEServers: rtcICE,
	})
	if err != nil {
		return nil, err
	}

	ps := &PeerSession{
		SessionID:   sessionID,
		Mode:        mode,
		sendSig:     sendSig,
		onClose:     onClose,
		pc:          pc,
		inputStopCh: make(chan struct{}),
		highInputCh: make(chan ControlMessage, 128),
		moveInputCh: make(chan ControlMessage, 1),
	}
	go ps.runInputDispatcher()

	var videoTrack *webrtc.TrackLocalStaticSample
	var av1Track *webrtc.TrackLocalStaticSample
	if ps.allowsDesktop() && len(ListDisplays()) > 0 {
		videoTrack, err = webrtc.NewTrackLocalStaticSample(
			webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeH264},
			"screen",
			"remote-screen",
		)
		if err == nil {
			if _, addErr := pc.AddTrack(videoTrack); addErr != nil {
				videoTrack = nil
			}
		}
		av1Track, err = webrtc.NewTrackLocalStaticSample(
			webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeAV1},
			"video-av1",
			"cf-remote",
		)
		if err == nil {
			if _, addErr := pc.AddTrack(av1Track); addErr != nil {
				av1Track = nil
			}
		}
	}

	var audioTrack *webrtc.TrackLocalStaticSample
	if ps.allowsDesktop() {
		audioTrack, err = webrtc.NewTrackLocalStaticSample(
			webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2},
			"audio",
			"cf-remote",
		)
		if err == nil {
			if _, addErr := pc.AddTrack(audioTrack); addErr != nil {
				audioTrack = nil
			}
		}
	}

	ps.videoStreamer = NewVideoStreamer(videoTrack, av1Track, func(v interface{}) {
		ps.sendControl(v)
	})
	if m := strings.ToLower(strings.TrimSpace(mode)); m == "kvm" || m == "input" {
		ps.videoStreamer.SetInitialPaused(true)
	}
	ps.audioStreamer = NewAudioStreamer(audioTrack, func(mode string, active bool, errMsg string) {
		ps.sendAudioStatus(mode, active, errMsg)
	})

	pc.OnICECandidate(func(c *webrtc.ICECandidate) {
		if c == nil {
			return
		}
		payload, _ := json.Marshal(c.ToJSON())
		ps.sendSig(SignalMessage{
			Type:      "ice",
			SessionID: ps.SessionID,
			Payload:   payload,
		})
	})

	pc.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		log.Printf("[RTC] Session %s state -> %s", ps.SessionID, state.String())
		switch state {
		case webrtc.PeerConnectionStateFailed, webrtc.PeerConnectionStateClosed:
			ps.Close()
		}
	})

	pc.OnDataChannel(func(dc *webrtc.DataChannel) {
		label := dc.Label()
		switch label {
		case "control", "ctrl":
			if !ps.allowsDesktop() {
				log.Printf("[RTC] Rejected control channel in mode=%q (session=%s)", ps.Mode, ps.SessionID)
				_ = dc.Close()
				return
			}
			ps.mu.Lock()
			ps.ctrlDC = dc
			ps.mu.Unlock()
			dc.OnOpen(func() {
				ps.startCursorPoller(dc)
				// Push fresh display geometry + native resolution so the browser always has live physical state.
				go func() {
					screens := ListDisplays()
					curW, curH, nativeW, nativeH := GetPhysicalDisplayInfo(0)
					ps.sendControl(map[string]interface{}{
						"t":             "screens_update",
						"screens":       screens,
						"width":         curW,
						"height":        curH,
						"native_width":  nativeW,
						"native_height": nativeH,
					})
				}()
			})
			dc.OnClose(func() {
				ps.stopCursorPoller()
			})
			dc.OnMessage(func(msg webrtc.DataChannelMessage) {
				ps.handleControlMessage(msg.Data)
			})
		case "files":
			if !ps.allowsFiles() {
				log.Printf("[RTC] Rejected files channel in mode=%q (session=%s)", ps.Mode, ps.SessionID)
				_ = dc.Close()
				return
			}
			fs := attachFilesDataChannel(dc)
			ps.mu.Lock()
			if ps.closed {
				ps.mu.Unlock()
				fs.Close()
				_ = dc.Close()
				return
			}
			if ps.fileSess != nil {
				ps.fileSess.Close()
			}
			ps.fileSess = fs
			ps.mu.Unlock()
		case "video":
			if !ps.allowsDesktop() {
				log.Printf("[RTC] Rejected video channel in mode=%q (session=%s)", ps.Mode, ps.SessionID)
				_ = dc.Close()
				return
			}
			ps.videoStreamer.SetDataChannel(dc)
			dc.OnOpen(func() {
				if ps.allowsDesktop() && len(ListDisplays()) > 0 {
					ps.videoStreamer.Start()
				}
			})
		case "terminal":
			if !ps.allowsTerminal() {
				log.Printf("[RTC] Rejected terminal channel in mode=%q (session=%s)", ps.Mode, ps.SessionID)
				_ = dc.Close()
				return
			}
			ps.mu.Lock()
			ps.termDC = dc
			ps.mu.Unlock()
			dc.OnMessage(func(msg webrtc.DataChannelMessage) {
				ps.handleTerminalMessage(msg.Data, false)
			})
		default:
			if strings.HasPrefix(label, "tcp:") {
				if !ps.allowsTCPTunnel() {
					log.Printf("[RTC] Rejected tcp channel %q in mode=%q (session=%s)", label, ps.Mode, ps.SessionID)
					_ = dc.Close()
					return
				}
				forceLocalhost := strings.EqualFold(strings.TrimSpace(ps.Mode), "vnc_p2p")
				ps.attachAgentTCPDataChannel(dc, label, forceLocalhost)
			} else {
				log.Printf("[RTC] Closing unknown channel %q (session=%s)", label, ps.SessionID)
				_ = dc.Close()
			}
		}
	})

	return ps, nil
}

func (ps *PeerSession) HandleOffer(raw json.RawMessage) error {
	var offer webrtc.SessionDescription
	if err := json.Unmarshal(raw, &offer); err != nil {
		return err
	}
	if err := ps.pc.SetRemoteDescription(offer); err != nil {
		return err
	}

	ps.mu.Lock()
	ps.remoteDescSet = true
	queued := ps.pendingICE
	ps.pendingICE = nil
	ps.mu.Unlock()

	for _, c := range queued {
		_ = ps.pc.AddICECandidate(c)
	}

	answer, err := ps.pc.CreateAnswer(nil)
	if err != nil {
		return err
	}
	if err := ps.pc.SetLocalDescription(answer); err != nil {
		return err
	}

	payload, _ := json.Marshal(answer)
	ps.sendSig(SignalMessage{
		Type:      "answer",
		SessionID: ps.SessionID,
		Payload:   payload,
	})
	return nil
}

func (ps *PeerSession) HandleICE(raw json.RawMessage) error {
	var cand webrtc.ICECandidateInit
	if err := json.Unmarshal(raw, &cand); err != nil {
		return err
	}
	ps.mu.Lock()
	if !ps.remoteDescSet {
		ps.pendingICE = append(ps.pendingICE, cand)
		ps.mu.Unlock()
		return nil
	}
	ps.mu.Unlock()
	return ps.pc.AddICECandidate(cand)
}

func (ps *PeerSession) sendControl(v interface{}) {
	ps.mu.Lock()
	dc := ps.ctrlDC
	ps.mu.Unlock()
	if dc == nil || dc.ReadyState() != webrtc.DataChannelStateOpen {
		return
	}
	b, _ := json.Marshal(v)
	_ = dc.SendText(string(b))
}

func (ps *PeerSession) stopCursorPoller() {
	ps.mu.Lock()
	ch := ps.cursorStopCh
	ps.cursorStopCh = nil
	ps.mu.Unlock()
	if ch != nil {
		close(ch)
	}
}

func (ps *PeerSession) startCursorPoller(dc *webrtc.DataChannel) {
	if !ps.allowsDesktop() {
		return
	}
	ps.mu.Lock()
	if ps.closed {
		ps.mu.Unlock()
		return
	}
	if ps.cursorStopCh != nil {
		close(ps.cursorStopCh)
	}
	stopCh := make(chan struct{})
	ps.cursorStopCh = stopCh
	ps.mu.Unlock()

	go func() {
		ticker := time.NewTicker(80 * time.Millisecond)
		defer ticker.Stop()
		lastShape := ""
		for {
			select {
			case <-stopCh:
				return
			case <-ps.inputStopCh:
				return
			case <-ticker.C:
				if dc.ReadyState() != webrtc.DataChannelStateOpen {
					return
				}
				shape := GetCurrentCursorShape()
				if shape != "" && shape != lastShape {
					lastShape = shape
					ps.sendControl(map[string]interface{}{
						"t":     "cursor_shape",
						"shape": shape,
					})
				}
			}
		}
	}()
}

func (ps *PeerSession) runInputDispatcher() {
	for {
		// Always drain high-priority discrete events (clicks, keys, hotkeys, wheel) before mouse moves
		select {
		case <-ps.inputStopCh:
			return
		case msg := <-ps.highInputCh:
			ps.execInput(msg)
			continue
		default:
		}

		select {
		case <-ps.inputStopCh:
			return
		case msg := <-ps.highInputCh:
			ps.execInput(msg)
		case mv := <-ps.moveInputCh:
			ps.execInput(mv)
		}
	}
}

func (ps *PeerSession) execInput(msg ControlMessage) {
	ps.mu.Lock()
	d := ps.displayIdx
	ps.mu.Unlock()
	switch msg.T {
	case "mouse_move":
		InjectMouseMove(d, msg.X, msg.Y)
	case "mouse_btn":
		InjectMouseButton(d, msg.Btn, msg.Down, msg.X, msg.Y)
	case "mouse_wheel":
		InjectMouseWheel(msg.DX, msg.DY)
	case "key":
		InjectKey(msg.Code, msg.Key, msg.Down)
	case "hotkey":
		InjectHotkey(msg.Keys)
	}
}

func (ps *PeerSession) SetInitialPaused(paused bool) {
	if ps.videoStreamer != nil {
		ps.videoStreamer.SetInitialPaused(paused)
	}
}

func (ps *PeerSession) sendAudioStatus(mode string, active bool, errMsg string) {
	payload := map[string]interface{}{
		"t":      "audio_status",
		"type":   "audio_status",
		"mode":   mode,
		"active": active,
		"error":  errMsg,
	}
	ps.sendControl(payload)
}

func (ps *PeerSession) handleAudioConfig(mode string) {
	mode = strings.ToLower(strings.TrimSpace(mode))
	if mode == "" {
		mode = "off"
	}
	if ps.audioStreamer == nil {
		ps.sendAudioStatus(mode, false, "audio streamer unavailable")
		return
	}
	active, err := ps.audioStreamer.SetMode(mode)
	errMsg := ""
	if err != nil {
		errMsg = err.Error()
	}
	ps.sendAudioStatus(mode, active, errMsg)
}

func (ps *PeerSession) handleControlMessage(raw []byte) {
	var msg ControlMessage
	if err := json.Unmarshal(raw, &msg); err != nil {
		return
	}
	kind := msg.T
	if kind == "" {
		kind = msg.Type
	}
	if ps.isViewOnly() {
		switch kind {
		case "ping", "video_cfg", "video_config", "audio_config", "audio_cfg":
			// allowed in read-only guest view mode
		default:
			// strictly drop mouse_move, mouse_btn, mouse_wheel, key, hotkey, clipboard_set, privacy_mode, display_mode, etc.
			return
		}
	}
	switch kind {
	case "ping":
		ps.sendControl(map[string]interface{}{"t": "pong", "ts": msg.TS})
	case "video_cfg", "video_config":
		cfg := ps.videoStreamer.GetConfig()
		if msg.Mode != "" {
			cfg.Mode = msg.Mode
		}
		if msg.Codec != "" {
			cfg.Codec = msg.Codec
		}
		if msg.FPS > 0 {
			cfg.FPS = msg.FPS
		}
		if msg.Quality > 0 {
			cfg.Quality = msg.Quality
		}
		if msg.Scale > 0 {
			cfg.Scale = msg.Scale
		}
		if msg.IdleSave != nil {
			cfg.IdleSave = *msg.IdleSave
		}
		if msg.TextSharp != nil {
			cfg.TextSharp = *msg.TextSharp
		}
		if msg.Display != nil {
			cfg.Display = *msg.Display
		}
		if msg.Enabled != nil {
			cfg.Enabled = *msg.Enabled
		}
		if msg.Paused != nil {
			cfg.Paused = *msg.Paused
		}
		ps.mu.Lock()
		ps.displayIdx = cfg.Display
		ps.mu.Unlock()
		go ps.videoStreamer.ApplyConfig(cfg)
	case "privacy_mode":
		enabled := false
		if msg.Enabled != nil {
			enabled = *msg.Enabled
		}
		go func(en bool) {
			mode, err := SetPrivacyMode(en)
			errMsg := ""
			if err != nil {
				errMsg = err.Error()
			}
			ps.sendControl(map[string]interface{}{
				"t":       "privacy_status",
				"enabled": en && err == nil,
				"mode":    mode,
				"error":   errMsg,
			})
		}(enabled)
	case "display_mode":
		go func(m ControlMessage) {
			ps.mu.Lock()
			dIdx := ps.displayIdx
			ps.mu.Unlock()
			if m.Display != nil {
				dIdx = *m.Display
			}

			// Release active DXGI/ddagrab capture cleanly before modeset so Windows display driver
			// never races with an open IDXGIOutputDuplication handle.
			shouldRestart := false
			if ps.videoStreamer != nil {
				vcfg := ps.videoStreamer.GetConfig()
				if vcfg.Enabled && !vcfg.Paused {
					shouldRestart = true
					ps.videoStreamer.Stop()
				}
			}

			if m.Restore {
				restored, err := RestorePhysicalDisplayMode()
				if restored && err == nil {
					time.Sleep(350 * time.Millisecond)
				}
				curW, curH, nativeW, nativeH := GetPhysicalDisplayInfo(dIdx)
				screens := ListDisplays()
				errMsg := ""
				if err != nil {
					errMsg = err.Error()
				}
				ps.sendControl(map[string]interface{}{
					"t":             "display_mode_status",
					"width":         curW,
					"height":        curH,
					"native_width":  nativeW,
					"native_height": nativeH,
					"restored":      restored,
					"screens":       screens,
					"error":         errMsg,
				})
				if shouldRestart && ps.videoStreamer != nil {
					ps.videoStreamer.Restart()
				}
				return
			}

			actualW, actualH, err := SetPhysicalDisplayMode(dIdx, m.Width, m.Height)
			if err == nil {
				time.Sleep(350 * time.Millisecond)
			}
			curW, curH, nativeW, nativeH := GetPhysicalDisplayInfo(dIdx)
			if curW > 0 && curH > 0 {
				actualW, actualH = curW, curH
			}
			screens := ListDisplays()
			errMsg := ""
			if err != nil {
				errMsg = err.Error()
			}
			ps.sendControl(map[string]interface{}{
				"t":             "display_mode_status",
				"width":         actualW,
				"height":        actualH,
				"native_width":  nativeW,
				"native_height": nativeH,
				"restored":      false,
				"screens":       screens,
				"error":         errMsg,
			})
			if shouldRestart && ps.videoStreamer != nil {
				ps.videoStreamer.Restart()
			}
		}(msg)
	case "audio_config", "audio_cfg":
		go ps.handleAudioConfig(msg.Mode)
	case "mouse_move":
		// Latest-only coalescing: drop stale intermediate move so cursor latency stays near 0ms
		select {
		case <-ps.moveInputCh:
		default:
		}
		select {
		case ps.moveInputCh <- msg:
		default:
		}
	case "mouse_btn", "mouse_wheel", "key", "hotkey":
		select {
		case ps.highInputCh <- msg:
		default:
		}
	case "clipboard_set":
		go SetClipboardText(msg.Text)
	}
}

func (ps *PeerSession) HandleWSSTerminal(msgType string, payload json.RawMessage) {
	if !ps.allowsTerminal() {
		log.Printf("[RTC] Rejected WSS terminal msg %q in mode=%q (session=%s)", msgType, ps.Mode, ps.SessionID)
		return
	}
	var tm TerminalMessage
	_ = json.Unmarshal(payload, &tm)
	switch msgType {
	case "term_open":
		tm.T = "open"
	case "term_open_ssh":
		tm.T = "open_ssh"
	case "term_in":
		tm.T = "in"
	case "term_resize":
		tm.T = "resize"
	case "term_close":
		tm.T = "close"
	}
	b, _ := json.Marshal(tm)
	ps.handleTerminalMessage(b, true)
}

func (ps *PeerSession) sendTermOutput(data []byte, viaWSS bool) {
	encoded := base64.StdEncoding.EncodeToString(data)
	outMsg := TerminalMessage{T: "out", Data: encoded, B64: true}
	if viaWSS {
		ps.sendSig(SignalMessage{
			Type:      "term_out",
			SessionID: ps.SessionID,
			Payload:   mustJSON(outMsg),
		})
		return
	}
	ps.mu.Lock()
	dc := ps.termDC
	ps.mu.Unlock()
	if dc != nil && dc.ReadyState() == webrtc.DataChannelStateOpen {
		b, _ := json.Marshal(outMsg)
		_ = dc.SendText(string(b))
	}
}

func (ps *PeerSession) sendTermExit(code int, viaWSS bool) {
	exitMsg := TerminalMessage{T: "exit", Code: code}
	if viaWSS {
		ps.sendSig(SignalMessage{
			Type:      "term_exit",
			SessionID: ps.SessionID,
			Payload:   mustJSON(exitMsg),
		})
		return
	}
	ps.mu.Lock()
	dc := ps.termDC
	ps.mu.Unlock()
	if dc != nil && dc.ReadyState() == webrtc.DataChannelStateOpen {
		b, _ := json.Marshal(exitMsg)
		_ = dc.SendText(string(b))
	}
}

func (ps *PeerSession) attachTerminalBackend(backend TerminalBackend, viaWSS bool) {
	ps.mu.Lock()
	if ps.closed {
		ps.mu.Unlock()
		_ = backend.Close()
		return
	}
	if ps.term != nil {
		_ = ps.term.Close()
	}
	ps.term = backend
	ps.termViaWSS = viaWSS
	ps.mu.Unlock()

	go func() {
		buf := make([]byte, 8192)
		for {
			n, err := backend.Read(buf)
			if n > 0 {
				ps.sendTermOutput(buf[:n], viaWSS)
			}
			if err != nil {
				ps.sendTermExit(0, viaWSS)
				return
			}
		}
	}()
}

func (ps *PeerSession) handleTerminalMessage(raw []byte, viaWSS bool) {
	if !ps.allowsTerminal() {
		return
	}
	var tm TerminalMessage
	if err := json.Unmarshal(raw, &tm); err != nil {
		return
	}
	switch tm.T {
	case "open":
		ptySess, err := StartPTY(tm.Cols, tm.Rows, tm.Shell)
		if err != nil {
			ps.sendTermOutput([]byte("\r\n[Agent Error] 启动本地终端失败: "+err.Error()+"\r\n"), viaWSS)
			ps.sendTermExit(1, viaWSS)
			return
		}
		ps.attachTerminalBackend(ptySess, viaWSS)

	case "open_ssh":
		go func(m TerminalMessage) {
			sshSess, err := StartSSHPTY(m.Host, m.Port, m.User, m.Password, m.PrivateKey, m.Cols, m.Rows)
			if err != nil {
				ps.sendTermOutput([]byte("\r\n\x1b[31m[SSH 登录失败]\x1b[0m "+err.Error()+"\r\n"), viaWSS)
				ps.sendTermExit(1, viaWSS)
				return
			}
			ps.attachTerminalBackend(sshSess, viaWSS)
		}(tm)

	case "in":
		ps.mu.Lock()
		p := ps.term
		ps.mu.Unlock()
		if p == nil {
			return
		}
		var data []byte
		if tm.B64 {
			data, _ = base64.StdEncoding.DecodeString(tm.Data)
		} else {
			data = []byte(tm.Data)
		}
		_, _ = p.Write(data)

	case "resize":
		ps.mu.Lock()
		p := ps.term
		ps.mu.Unlock()
		if p != nil {
			_ = p.Resize(tm.Cols, tm.Rows)
		}

	case "close":
		ps.mu.Lock()
		if ps.term != nil {
			_ = ps.term.Close()
			ps.term = nil
		}
		ps.mu.Unlock()
	}
}

func (ps *PeerSession) Close() {
	ps.mu.Lock()
	if ps.closed {
		ps.mu.Unlock()
		return
	}
	ps.closed = true
	p := ps.term
	ps.term = nil
	fs := ps.fileSess
	ps.fileSess = nil
	cursorStop := ps.cursorStopCh
	ps.cursorStopCh = nil
	vs := ps.videoStreamer
	as := ps.audioStreamer
	pc := ps.pc
	onClose := ps.onClose
	ps.mu.Unlock()

	// CRITICAL SAFETY: always restore host privacy screen & physical display resolution when a desktop session closes
	if ps.allowsDesktop() && !ps.isViewOnly() {
		CleanupPrivacyMode()
		_, _ = RestorePhysicalDisplayMode()
	}

	if cursorStop != nil {
		close(cursorStop)
	}
	if ps.inputStopCh != nil {
		close(ps.inputStopCh)
	}
	if fs != nil {
		fs.Close()
	}
	if vs != nil {
		vs.Stop()
	}
	if as != nil {
		as.Stop()
	}
	if p != nil {
		_ = p.Close()
	}
	if pc != nil {
		_ = pc.Close()
	}
	if onClose != nil {
		onClose()
	}
}
