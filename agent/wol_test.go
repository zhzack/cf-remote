package main

import (
	"bytes"
	"encoding/json"
	"testing"
)

func TestBuildMagicPacketValid(t *testing.T) {
	expectedMAC := []byte{0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff}
	inputs := []string{
		"aa:bb:cc:dd:ee:ff",
		"AA:BB:CC:DD:EE:FF",
		"aa-bb-cc-dd-ee-ff",
		" AA-BB-CC-DD-EE-FF ",
	}

	for _, in := range inputs {
		pkt, canonical, err := BuildMagicPacket(in)
		if err != nil {
			t.Fatalf("BuildMagicPacket(%q) unexpected error: %v", in, err)
		}
		if canonical != "aa:bb:cc:dd:ee:ff" {
			t.Fatalf("BuildMagicPacket(%q) canonical=%q, want aa:bb:cc:dd:ee:ff", in, canonical)
		}
		if len(pkt) != 102 {
			t.Fatalf("BuildMagicPacket(%q) len=%d, want 102", in, len(pkt))
		}
		for i := 0; i < 6; i++ {
			if pkt[i] != 0xFF {
				t.Fatalf("BuildMagicPacket(%q) header byte %d = 0x%02x, want 0xFF", in, i, pkt[i])
			}
		}
		for rep := 0; rep < 16; rep++ {
			seg := pkt[6+rep*6 : 6+(rep+1)*6]
			if !bytes.Equal(seg, expectedMAC) {
				t.Fatalf("BuildMagicPacket(%q) repetition %d = %x, want %x", in, rep, seg, expectedMAC)
			}
		}
	}
}

func TestBuildMagicPacketInvalid(t *testing.T) {
	invalid := []string{
		"",
		"   ",
		"aa:bb:cc:dd:ee",
		"aa:bb:cc:dd:ee:ff:00",
		"aa:bb-cc:dd:ee:ff",
		"zz:bb:cc:dd:ee:ff",
		"a:b:c:d:e:f",
		"aabbccddeeff",
		"aabb.ccdd.eeff",
		"00:00:00:00:00:00",
		"00-00-00-00-00-00",
	}

	for _, in := range invalid {
		if pkt, _, err := BuildMagicPacket(in); err == nil {
			t.Fatalf("BuildMagicPacket(%q) expected error, got packet len=%d", in, len(pkt))
		}
	}
}

func TestPowerCommandAllowlist(t *testing.T) {
	platforms := []string{"windows", "darwin", "linux"}
	actions := []string{"lock", "sleep", "reboot", "shutdown"}
	for _, goos := range platforms {
		for _, act := range actions {
			bin, args, err := buildPowerCommand(goos, act)
			if err != nil {
				t.Fatalf("buildPowerCommand(%q, %q) unexpected error: %v", goos, act, err)
			}
			if bin == "" || len(args) == 0 {
				t.Fatalf("buildPowerCommand(%q, %q) returned empty command: %q %v", goos, act, bin, args)
			}
		}
	}

	badActions := []string{"", "hibernate", "poweroff", "reboot; rm -rf /", "LOCK_ALL"}
	for _, bad := range badActions {
		if _, _, err := buildPowerCommand("linux", bad); err == nil {
			t.Fatalf("buildPowerCommand(linux, %q) expected error, got nil", bad)
		}
	}
}

func TestHandlePowerActionRejectsDisallowed(t *testing.T) {
	var got SignalMessage
	HandlePowerAction("req-1", json.RawMessage(`{"action":"format_disk"}`), func(m SignalMessage) {
		got = m
	})
	if got.Type != "power_res" || got.ReqID != "req-1" {
		t.Fatalf("unexpected signal message: %+v", got)
	}
	var res PowerActionRes
	if err := json.Unmarshal(got.Payload, &res); err != nil {
		t.Fatalf("unmarshal power_res: %v", err)
	}
	if res.OK || res.Error == "" {
		t.Fatalf("expected error response, got %+v", res)
	}
}

func TestPeerSessionViewOnlyEnforcement(t *testing.T) {
	ps := &PeerSession{Mode: "view"}
	if !ps.isViewOnly() {
		t.Fatal("expected isViewOnly() to be true for mode=view")
	}
	if !ps.allowsDesktop() {
		t.Fatal("expected allowsDesktop() to be true for mode=view")
	}
	if ps.allowsTerminal() {
		t.Fatal("expected allowsTerminal() to be false for mode=view")
	}
	if ps.allowsFiles() {
		t.Fatal("expected allowsFiles() to be false for mode=view")
	}
	if ps.allowsTCPTunnel() {
		t.Fatal("expected allowsTCPTunnel() to be false for mode=view")
	}

	full := &PeerSession{Mode: "full"}
	if full.isViewOnly() {
		t.Fatal("expected isViewOnly() to be false for mode=full")
	}
	if !full.allowsDesktop() || !full.allowsTerminal() || !full.allowsFiles() {
		t.Fatal("expected full mode to allow desktop, terminal, and files")
	}
}
