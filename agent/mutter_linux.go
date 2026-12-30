//go:build linux

package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/godbus/dbus/v5"
)

const (
	mutterRDDest     = "org.gnome.Mutter.RemoteDesktop"
	mutterRDPath     = "/org/gnome/Mutter/RemoteDesktop"
	mutterRDIface    = "org.gnome.Mutter.RemoteDesktop"
	mutterRDSessIf   = "org.gnome.Mutter.RemoteDesktop.Session"
	mutterSCDest     = "org.gnome.Mutter.ScreenCast"
	mutterSCPath     = "/org/gnome/Mutter/ScreenCast"
	mutterSCIface    = "org.gnome.Mutter.ScreenCast"
	mutterSCSessIf   = "org.gnome.Mutter.ScreenCast.Session"
	mutterSCStreamIf = "org.gnome.Mutter.ScreenCast.Stream"
)

func isWaylandSession() bool {
	if strings.EqualFold(os.Getenv("XDG_SESSION_TYPE"), "wayland") {
		return true
	}
	return os.Getenv("WAYLAND_DISPLAY") != ""
}

type mutterSessionState struct {
	conn       *dbus.Conn
	rdSessPath dbus.ObjectPath
	scSessPath dbus.ObjectPath
	streamPath dbus.ObjectPath
	nodeID     uint32
	mappingID  string
	width      int
	height     int
	connector  string
}

type mutterManager struct {
	mu   sync.Mutex
	sess *mutterSessionState
}

var globalMutter = &mutterManager{}

func (m *mutterManager) ensureLocked() (*mutterSessionState, error) {
	if m.sess != nil && m.sess.conn != nil && m.sess.nodeID != 0 {
		return m.sess, nil
	}
	m.resetLocked()

	conn, err := dbus.ConnectSessionBus()
	if err != nil {
		return nil, fmt.Errorf("connect session dbus: %w", err)
	}

	cleanup := func() {
		_ = conn.Close()
	}

	// 1. Create Mutter RemoteDesktop session
	var rdSessPath dbus.ObjectPath
	if err := conn.Object(mutterRDDest, mutterRDPath).Call(mutterRDIface+".CreateSession", 0).Store(&rdSessPath); err != nil {
		cleanup()
		return nil, fmt.Errorf("Mutter RemoteDesktop.CreateSession: %w", err)
	}

	rdObj := conn.Object(mutterRDDest, rdSessPath)
	sidVar, err := rdObj.GetProperty(mutterRDSessIf + ".SessionId")
	if err != nil {
		cleanup()
		return nil, fmt.Errorf("Mutter RemoteDesktop.SessionId: %w", err)
	}
	sid, _ := sidVar.Value().(string)
	if sid == "" {
		cleanup()
		return nil, errors.New("Mutter RemoteDesktop returned empty SessionId")
	}

	// 2. Create paired Mutter ScreenCast session linked to RemoteDesktop SessionId
	var scSessPath dbus.ObjectPath
	scProps := map[string]dbus.Variant{
		"remote-desktop-session-id": dbus.MakeVariant(sid),
	}
	if err := conn.Object(mutterSCDest, mutterSCPath).Call(mutterSCIface+".CreateSession", 0, scProps).Store(&scSessPath); err != nil {
		cleanup()
		return nil, fmt.Errorf("Mutter ScreenCast.CreateSession: %w", err)
	}

	// 3. RecordMonitor (primary monitor when connector is "") with embedded cursor (cursor-mode=1)
	var streamPath dbus.ObjectPath
	recProps := map[string]dbus.Variant{
		"cursor-mode": dbus.MakeVariant(uint32(1)),
	}
	if err := conn.Object(mutterSCDest, scSessPath).Call(mutterSCSessIf+".RecordMonitor", 0, "", recProps).Store(&streamPath); err != nil {
		cleanup()
		return nil, fmt.Errorf("Mutter ScreenCast.RecordMonitor: %w", err)
	}

	// 4. Subscribe to PipeWireStreamAdded & Closed BEFORE calling Start()
	sigCh := make(chan *dbus.Signal, 16)
	conn.Signal(sigCh)
	_ = conn.AddMatchSignal(
		dbus.WithMatchObjectPath(streamPath),
		dbus.WithMatchInterface(mutterSCStreamIf),
		dbus.WithMatchMember("PipeWireStreamAdded"),
	)
	_ = conn.AddMatchSignal(
		dbus.WithMatchObjectPath(rdSessPath),
		dbus.WithMatchInterface(mutterRDSessIf),
		dbus.WithMatchMember("Closed"),
	)

	// 5. Start RemoteDesktop session (automatically starts linked ScreenCast stream)
	if err := rdObj.Call(mutterRDSessIf+".Start", 0).Err; err != nil {
		cleanup()
		return nil, fmt.Errorf("Mutter RemoteDesktop.Start: %w", err)
	}

	var nodeID uint32
	deadline := time.After(5 * time.Second)
	for nodeID == 0 {
		select {
		case sig := <-sigCh:
			if sig == nil {
				cleanup()
				return nil, errors.New("dbus signal channel closed")
			}
			if sig.Name == mutterSCStreamIf+".PipeWireStreamAdded" && len(sig.Body) > 0 {
				if id, ok := sig.Body[0].(uint32); ok {
					nodeID = id
				}
			} else if sig.Name == mutterRDSessIf+".Closed" {
				cleanup()
				return nil, errors.New("Mutter RemoteDesktop session closed during start")
			}
		case <-deadline:
			_ = rdObj.Call(mutterRDSessIf+".Stop", 0).Err
			cleanup()
			return nil, errors.New("timeout waiting for PipeWireStreamAdded from Mutter")
		}
	}

	// 6. Read Stream Parameters (mapping-id, size, output-name)
	mappingID := ""
	width, height := 1920, 1080
	connector := ""
	streamObj := conn.Object(mutterSCDest, streamPath)
	if paramVar, err := streamObj.GetProperty(mutterSCStreamIf + ".Parameters"); err == nil {
		if pm, ok := paramVar.Value().(map[string]dbus.Variant); ok {
			if v, ok := pm["mapping-id"]; ok {
				mappingID, _ = v.Value().(string)
			}
			if v, ok := pm["output-name"]; ok {
				connector, _ = v.Value().(string)
			}
			if v, ok := pm["size"]; ok {
				if tup, ok := v.Value().([]interface{}); ok && len(tup) == 2 {
					if w32, ok := tup[0].(int32); ok && w32 > 0 {
						width = int(w32)
					}
					if h32, ok := tup[1].(int32); ok && h32 > 0 {
						height = int(h32)
					}
				}
			}
		}
	}

	sess := &mutterSessionState{
		conn:       conn,
		rdSessPath: rdSessPath,
		scSessPath: scSessPath,
		streamPath: streamPath,
		nodeID:     nodeID,
		mappingID:  mappingID,
		width:      width,
		height:     height,
		connector:  connector,
	}
	m.sess = sess

	// Background watcher: clear cached session if Mutter closes it (e.g., screen lock / logout)
	go func(s *mutterSessionState, ch chan *dbus.Signal) {
		for sig := range ch {
			if sig != nil && sig.Name == mutterRDSessIf+".Closed" {
				log.Printf("[Mutter] RemoteDesktop session closed by compositor; will recreate on demand")
				m.mu.Lock()
				if m.sess == s {
					m.resetLocked()
				}
				m.mu.Unlock()
				return
			}
		}
	}(sess, sigCh)

	log.Printf("[Mutter] Wayland RemoteDesktop+ScreenCast ready: node=%d connector=%s size=%dx%d mapping=%s",
		nodeID, connector, width, height, mappingID)
	return sess, nil
}

func (m *mutterManager) resetLocked() {
	if m.sess == nil {
		return
	}
	if m.sess.conn != nil {
		if m.sess.rdSessPath != "" {
			_ = m.sess.conn.Object(mutterRDDest, m.sess.rdSessPath).Call(mutterRDSessIf+".Stop", 0).Err
		}
		_ = m.sess.conn.Close()
	}
	m.sess = nil
}

func (m *mutterManager) getSession() (*mutterSessionState, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.ensureLocked()
}

func (m *mutterManager) invalidate(s *mutterSessionState) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.sess == s {
		m.resetLocked()
	}
}

type linuxGstCaps struct {
	once         sync.Once
	gstLaunch    string
	encoder      string // "nvh264enc", "vah264enc", "vah264lpenc", "x264enc"
	hasH264Parse bool
	hasScale     bool
	hasRate      bool
}

var gstCaps linuxGstCaps

func probeGstElement(name string) bool {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	return exec.CommandContext(ctx, "gst-inspect-1.0", name).Run() == nil
}

func detectLinuxGstCaps() (gstLaunch, encoder string, hasParse, hasScale, hasRate bool) {
	gstCaps.once.Do(func() {
		bin, err := exec.LookPath("gst-launch-1.0")
		if err != nil {
			return
		}
		if !probeGstElement("pipewiresrc") {
			return
		}
		gstCaps.gstLaunch = bin
		gstCaps.hasH264Parse = probeGstElement("h264parse")
		gstCaps.hasScale = probeGstElement("videoscale")
		gstCaps.hasRate = probeGstElement("videorate")

		for _, enc := range []string{"nvh264enc", "vah264enc", "vah264lpenc", "x264enc"} {
			if probeGstElement(enc) {
				gstCaps.encoder = enc
				break
			}
		}
		log.Printf("[Video] Linux Wayland GStreamer probe: encoder=%s h264parse=%v scale=%v rate=%v",
			gstCaps.encoder, gstCaps.hasH264Parse, gstCaps.hasScale, gstCaps.hasRate)
	})
	return gstCaps.gstLaunch, gstCaps.encoder, gstCaps.hasH264Parse, gstCaps.hasScale, gstCaps.hasRate
}

// startLinuxWaylandH264 streams native GNOME Wayland ScreenCast (PipeWire) through GPU hardware H.264
// (nvh264enc on NVIDIA / vah264enc / vah264lpenc on Intel/AMD / x264enc fallback) into WebRTC VideoTrack.
func (vs *VideoStreamer) startLinuxWaylandH264(ctx context.Context, sc ScreenDesc, cfg VideoConfig, outW, outH int, forceSW bool) (bool, error) {
	if !isWaylandSession() {
		return false, nil
	}
	gstLaunch, enc, hasParse, hasScale, hasRate := detectLinuxGstCaps()
	if gstLaunch == "" || enc == "" {
		return false, nil
	}
	if forceSW && probeGstElement("x264enc") {
		enc = "x264enc"
	}

	sess, err := globalMutter.getSession()
	if err != nil {
		log.Printf("[Video] Mutter Wayland ScreenCast unavailable (%v), falling back", err)
		return false, nil
	}

	if sess.width > 0 && sess.height > 0 {
		outW = int(float64(sess.width)*cfg.Scale) &^ 1
		outH = int(float64(sess.height)*cfg.Scale) &^ 1
		if outW < 320 {
			outW = sess.width &^ 1
			outH = sess.height &^ 1
		}
	}

	fps := cfg.FPS
	if fps < 5 {
		fps = 30
	}
	if fps > 120 {
		fps = 120
	}
	keepaliveMs := 1000 / fps
	if keepaliveMs < 8 {
		keepaliveMs = 8
	}
	cfgForRate := cfg
	cfgForRate.FPS = fps
	bitrateKbps := computeH264BitrateKbpsForConfig(cfgForRate, outW, outH)

	args := []string{
		"-q",
		"pipewiresrc",
		fmt.Sprintf("path=%d", sess.nodeID),
		"do-timestamp=true",
		fmt.Sprintf("keepalive-time=%d", keepaliveMs),
		"always-copy=true",
	}

	if hasRate {
		args = append(args, "!", "videorate", "!", fmt.Sprintf("video/x-raw,framerate=%d/1", fps))
	}
	if hasScale && (outW != sess.width || outH != sess.height) {
		scaleMethod := 0
		if cfg.TextSharp {
			scaleMethod = 3 // lanczos
		}
		args = append(args, "!", "videoscale", fmt.Sprintf("method=%d", scaleMethod), "!", fmt.Sprintf("video/x-raw,width=%d,height=%d", outW, outH))
	}

	engineLabel := "h264-wl"
	switch enc {
	case "nvh264enc":
		engineLabel = "h264-nvenc-wl"
		nvArgs := []string{
			"!", "videoconvert",
			"!", "video/x-raw,format=NV12",
			"!", "nvh264enc",
			fmt.Sprintf("bitrate=%d", bitrateKbps),
			fmt.Sprintf("gop-size=%d", fps),
			"zerolatency=true",
			"bframes=0",
			"preset=low-latency-hp",
		}
		if cfg.IdleSave {
			qp := 23
			if cfg.TextSharp {
				qp = 18
			}
			nvArgs = append(nvArgs,
				"rc-mode=vbr",
				fmt.Sprintf("qp-const=%d", qp),
				fmt.Sprintf("max-bitrate=%d", bitrateKbps),
			)
		} else {
			nvArgs = append(nvArgs, "rc-mode=cbr")
		}
		args = append(args, nvArgs...)
	case "vah264enc":
		engineLabel = "h264-vaapi-wl"
		args = append(args,
			"!", "videoconvert",
			"!", "video/x-raw,format=NV12",
			"!", "vah264enc",
			fmt.Sprintf("bitrate=%d", bitrateKbps),
			fmt.Sprintf("key-int-max=%d", fps),
			"b-frames=0",
			"target-usage=7",
		)
	case "vah264lpenc":
		engineLabel = "h264-vaapi-wl"
		args = append(args,
			"!", "videoconvert",
			"!", "video/x-raw,format=NV12",
			"!", "vah264lpenc",
			fmt.Sprintf("key-int-max=%d", fps),
			"b-frames=0",
			"target-usage=7",
		)
	default:
		engineLabel = "h264-x264-wl"
		x264Args := []string{
			"!", "videoconvert",
			"!", "video/x-raw,format=I420",
			"!", "x264enc",
			"tune=zerolatency",
			"speed-preset=ultrafast",
			fmt.Sprintf("bitrate=%d", bitrateKbps),
			fmt.Sprintf("key-int-max=%d", fps),
			"bframes=0",
		}
		if cfg.IdleSave {
			q := 24
			if cfg.TextSharp {
				q = 18
			}
			x264Args = append(x264Args, "pass=qual", fmt.Sprintf("quantizer=%d", q))
		}
		args = append(args, x264Args...)
	}

	if hasParse {
		args = append(args, "!", "h264parse", "config-interval=-1")
	}
	args = append(args,
		"!", "video/x-h264,stream-format=byte-stream,alignment=au",
		"!", "fdsink", "fd=1",
	)

	cmd := exec.CommandContext(ctx, gstLaunch, args...)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return true, err
	}
	stderrBuf := &cappedBuffer{max: maxStderrBytes}
	cmd.Stderr = stderrBuf
	if err := cmd.Start(); err != nil {
		return true, err
	}
	defer func() {
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
		_ = cmd.Wait()
	}()

	err = vs.pumpAnnexBToWebRTC(ctx, stdout, stderrBuf, engineLabel, outW, outH, fps)
	if err != nil && ctx.Err() == nil && !errors.Is(err, io.EOF) {
		// Invalidate Mutter session if GStreamer pipeline failed (e.g. target node vanished)
		if strings.Contains(strings.ToLower(stderrBuf.String()), "target not found") ||
			strings.Contains(strings.ToLower(stderrBuf.String()), "stream error") {
			globalMutter.invalidate(sess)
		}
	}
	return true, err
}

// --- Native GNOME Wayland Input Injection via org.gnome.Mutter.RemoteDesktop.Session ---

func mutterInjectMouseMove(nx, ny float64) bool {
	if !isWaylandSession() {
		return false
	}
	sess, err := globalMutter.getSession()
	if err != nil || sess.mappingID == "" {
		return false
	}
	x := nx * float64(sess.width)
	y := ny * float64(sess.height)
	call := sess.conn.Object(mutterRDDest, sess.rdSessPath).Call(
		mutterRDSessIf+".NotifyPointerMotionAbsolute", 0, sess.mappingID, x, y,
	)
	if call.Err != nil {
		globalMutter.invalidate(sess)
		return false
	}
	return true
}

func mutterInjectMouseButton(btn string, down bool, nx, ny float64) bool {
	if !isWaylandSession() {
		return false
	}
	sess, err := globalMutter.getSession()
	if err != nil {
		return false
	}
	if sess.mappingID != "" {
		x := nx * float64(sess.width)
		y := ny * float64(sess.height)
		_ = sess.conn.Object(mutterRDDest, sess.rdSessPath).Call(
			mutterRDSessIf+".NotifyPointerMotionAbsolute", 0, sess.mappingID, x, y,
		).Err
	}
	var evBtn int32 = 0x110 // BTN_LEFT
	switch btn {
	case "right":
		evBtn = 0x111 // BTN_RIGHT
	case "middle":
		evBtn = 0x112 // BTN_MIDDLE
	}
	call := sess.conn.Object(mutterRDDest, sess.rdSessPath).Call(
		mutterRDSessIf+".NotifyPointerButton", 0, evBtn, down,
	)
	if call.Err != nil {
		globalMutter.invalidate(sess)
		return false
	}
	return true
}

func mutterInjectMouseWheel(dx, dy int) bool {
	if !isWaylandSession() {
		return false
	}
	sess, err := globalMutter.getSession()
	if err != nil {
		return false
	}
	obj := sess.conn.Object(mutterRDDest, sess.rdSessPath)
	if dy != 0 {
		// In libinput/Mutter: axis=0 is vertical, positive steps scroll down, negative scroll up
		var steps int32 = 1
		if dy > 0 {
			steps = -1
		}
		if err := obj.Call(mutterRDSessIf+".NotifyPointerAxisDiscrete", 0, uint32(0), steps).Err; err != nil {
			globalMutter.invalidate(sess)
			return false
		}
	}
	if dx != 0 {
		var steps int32 = 1
		if dx < 0 {
			steps = -1
		}
		_ = obj.Call(mutterRDSessIf+".NotifyPointerAxisDiscrete", 0, uint32(1), steps).Err
	}
	return true
}

func mutterInjectKey(code, key string, down bool) bool {
	if !isWaylandSession() {
		return false
	}
	ks := domToX11KeysymU32(code, key)
	if ks == 0 {
		return false
	}
	sess, err := globalMutter.getSession()
	if err != nil {
		return false
	}
	if err := sess.conn.Object(mutterRDDest, sess.rdSessPath).Call(
		mutterRDSessIf+".NotifyKeyboardKeysym", 0, ks, down,
	).Err; err != nil {
		globalMutter.invalidate(sess)
		return false
	}
	return true
}

func mutterInjectHotkey(keys []string) bool {
	if !isWaylandSession() || len(keys) == 0 {
		return false
	}
	sess, err := globalMutter.getSession()
	if err != nil {
		return false
	}
	var syms []uint32
	for _, k := range keys {
		if ks := hotkeyNameToX11KeysymU32(k); ks != 0 {
			syms = append(syms, ks)
		}
	}
	if len(syms) == 0 {
		return false
	}
	obj := sess.conn.Object(mutterRDDest, sess.rdSessPath)
	for _, ks := range syms {
		_ = obj.Call(mutterRDSessIf+".NotifyKeyboardKeysym", 0, ks, true).Err
	}
	time.Sleep(25 * time.Millisecond)
	for i := len(syms) - 1; i >= 0; i-- {
		_ = obj.Call(mutterRDSessIf+".NotifyKeyboardKeysym", 0, syms[i], false).Err
	}
	return true
}

func hotkeyNameToX11KeysymU32(name string) uint32 {
	switch strings.ToLower(strings.TrimSpace(name)) {
	case "ctrl", "control":
		return 0xFFE3
	case "alt":
		return 0xFFE9
	case "shift":
		return 0xFFE1
	case "win", "meta", "super", "cmd":
		return 0xFFEB
	case "del", "delete":
		return 0xFFFF
	case "esc", "escape":
		return 0xFF1B
	case "tab":
		return 0xFF09
	case "enter", "return":
		return 0xFF0D
	case "space":
		return 0x0020
	case "f1":
		return 0xFFBE
	case "f2":
		return 0xFFBF
	case "f3":
		return 0xFFC0
	case "f4":
		return 0xFFC1
	case "f5":
		return 0xFFC2
	case "f6":
		return 0xFFC3
	case "f7":
		return 0xFFC4
	case "f8":
		return 0xFFC5
	case "f9":
		return 0xFFC6
	case "f10":
		return 0xFFC7
	case "f11":
		return 0xFFC8
	case "f12":
		return 0xFFC9
	default:
		if r, size := utf8.DecodeRuneInString(name); size == len(name) && r >= 0x20 && r <= 0x7E {
			return uint32(r)
		}
		return 0
	}
}

func domToX11KeysymU32(code, key string) uint32 {
	switch code {
	case "Backspace":
		return 0xFF08
	case "Tab":
		return 0xFF09
	case "Enter", "NumpadEnter":
		return 0xFF0D
	case "Pause":
		return 0xFF13
	case "ScrollLock":
		return 0xFF14
	case "Escape":
		return 0xFF1B
	case "Home":
		return 0xFF50
	case "ArrowLeft":
		return 0xFF51
	case "ArrowUp":
		return 0xFF52
	case "ArrowRight":
		return 0xFF53
	case "ArrowDown":
		return 0xFF54
	case "PageUp":
		return 0xFF55
	case "PageDown":
		return 0xFF56
	case "End":
		return 0xFF57
	case "Insert":
		return 0xFF63
	case "Delete":
		return 0xFFFF
	case "PrintScreen":
		return 0xFF61
	case "CapsLock":
		return 0xFFE5
	case "NumLock":
		return 0xFF7F
	case "ShiftLeft":
		return 0xFFE1
	case "ShiftRight":
		return 0xFFE2
	case "ControlLeft":
		return 0xFFE3
	case "ControlRight":
		return 0xFFE4
	case "AltLeft":
		return 0xFFE9
	case "AltRight":
		return 0xFFEA
	case "MetaLeft":
		return 0xFFEB
	case "MetaRight":
		return 0xFFEC
	case "Space":
		return 0x0020
	case "F1":
		return 0xFFBE
	case "F2":
		return 0xFFBF
	case "F3":
		return 0xFFC0
	case "F4":
		return 0xFFC1
	case "F5":
		return 0xFFC2
	case "F6":
		return 0xFFC3
	case "F7":
		return 0xFFC4
	case "F8":
		return 0xFFC5
	case "F9":
		return 0xFFC6
	case "F10":
		return 0xFFC7
	case "F11":
		return 0xFFC8
	case "F12":
		return 0xFFC9
	}
	if len(key) > 0 {
		if r, size := utf8.DecodeRuneInString(key); size == len(key) {
			if r >= 0x20 && r <= 0x7E {
				return uint32(r)
			}
			if r >= 0xA0 {
				return 0x01000000 | uint32(r) // Standard X11 Unicode keysym encoding
			}
		}
	}
	if strings.HasPrefix(code, "Key") && len(code) == 4 {
		c := code[3]
		if c >= 'A' && c <= 'Z' {
			return uint32(c - 'A' + 'a')
		}
	}
	if strings.HasPrefix(code, "Digit") && len(code) == 6 {
		return uint32(code[5])
	}
	return 0
}
