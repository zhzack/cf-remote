package main

import (
	"fmt"
	"log"
	"net"

	"github.com/pion/turn/v3"
)

type TURNConfig struct {
	PublicIP   string
	Port       int
	Realm      string
	Secret     string
	MinPort    uint16
	MaxPort    uint16
	EnableTCP  bool
}

func isAllowedTURNPeerIP(ip net.IP) bool {
	if ip == nil {
		return false
	}
	if v4 := ip.To4(); v4 != nil {
		ip = v4
	}
	if ip.IsLoopback() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() ||
		ip.IsPrivate() || ip.IsUnspecified() || ip.IsMulticast() {
		return false
	}
	return true
}

func StartTURNServer(cfg TURNConfig) (*turn.Server, error) {
	if cfg.PublicIP == "" {
		return nil, fmt.Errorf("PUBLIC_IP is required to start TURN server")
	}
	parsedIP := net.ParseIP(cfg.PublicIP)
	if parsedIP == nil {
		return nil, fmt.Errorf("invalid PUBLIC_IP: %s", cfg.PublicIP)
	}

	udpAddr := fmt.Sprintf("0.0.0.0:%d", cfg.Port)
	udpListener, err := net.ListenPacket("udp4", udpAddr)
	if err != nil {
		return nil, fmt.Errorf("listen TURN UDP %s: %w", udpAddr, err)
	}

	relayGen := &turn.RelayAddressGeneratorPortRange{
		RelayAddress: parsedIP,
		Address:      "0.0.0.0",
		MinPort:      cfg.MinPort,
		MaxPort:      cfg.MaxPort,
	}

	permHandler := func(clientAddr net.Addr, peerIP net.IP) bool {
		if !isAllowedTURNPeerIP(peerIP) {
			log.Printf("[TURN] Denied peer permission from %v to disallowed IP %v", clientAddr, peerIP)
			return false
		}
		return true
	}

	serverCfg := turn.ServerConfig{
		Realm: cfg.Realm,
		AuthHandler: func(username string, realm string, srcAddr net.Addr) ([]byte, bool) {
			return ValidateTURNCredential(username, realm, cfg.Secret)
		},
		PacketConnConfigs: []turn.PacketConnConfig{
			{
				PacketConn:            udpListener,
				RelayAddressGenerator: relayGen,
				PermissionHandler:     permHandler,
			},
		},
	}

	var tcpListener net.Listener
	if cfg.EnableTCP {
		tcpAddr := fmt.Sprintf("0.0.0.0:%d", cfg.Port)
		ln, err := net.Listen("tcp4", tcpAddr)
		if err != nil {
			log.Printf("[TURN] Warning: TCP listen on %s failed (%v); continuing with UDP only", tcpAddr, err)
		} else {
			tcpListener = ln
			serverCfg.ListenerConfigs = []turn.ListenerConfig{
				{
					Listener:              tcpListener,
					RelayAddressGenerator: relayGen,
					PermissionHandler:     permHandler,
				},
			}
		}
	}

	srv, err := turn.NewServer(serverCfg)
	if err != nil {
		_ = udpListener.Close()
		if tcpListener != nil {
			_ = tcpListener.Close()
		}
		return nil, fmt.Errorf("create TURN server: %w", err)
	}

	log.Printf("[TURN] Listening on UDP/TCP :%d (public=%s, realm=%s, relay_ports=%d-%d)",
		cfg.Port, cfg.PublicIP, cfg.Realm, cfg.MinPort, cfg.MaxPort)
	return srv, nil
}
