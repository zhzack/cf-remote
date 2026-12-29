package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"sync"
	"time"

	v1 "github.com/fatedier/frp/pkg/config/v1"
	frplog "github.com/fatedier/frp/pkg/util/log"
	frpserver "github.com/fatedier/frp/server"
)

type EmbeddedFRPSConfig struct {
	BindPort  int
	AuthToken string
	AdminPort int
}

type FRPSProxyInfo struct {
	Name            string `json:"name"`
	Type            string `json:"type"`
	Status          string `json:"status"`
	CurConns        int64  `json:"cur_conns"`
	TodayTrafficIn  int64  `json:"today_traffic_in"`
	TodayTrafficOut int64  `json:"today_traffic_out"`
	LastStartTime   string `json:"last_start_time,omitempty"`
	RemotePort      int    `json:"remote_port,omitempty"`
}

type FRPSStatus struct {
	Enabled         bool            `json:"enabled"`
	Embedded        bool            `json:"embedded"`
	BindPort        int             `json:"bind_port"`
	Version         string          `json:"version,omitempty"`
	ClientCounts    int64           `json:"client_counts"`
	CurConns        int64           `json:"cur_conns"`
	TotalTrafficIn  int64           `json:"total_traffic_in"`
	TotalTrafficOut int64           `json:"total_traffic_out"`
	Proxies         []FRPSProxyInfo `json:"proxies"`
	Error           string          `json:"error,omitempty"`
}

type EmbeddedFRPS struct {
	mu        sync.Mutex
	cfg       EmbeddedFRPSConfig
	adminUser string
	adminPass string
	svr       *frpserver.Service
	cancel    context.CancelFunc
	httpCli   *http.Client
}

func randomHexToken(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func StartEmbeddedFRPS(cfg EmbeddedFRPSConfig) (*EmbeddedFRPS, error) {
	if cfg.BindPort <= 0 {
		return nil, nil
	}
	if cfg.AdminPort <= 0 {
		cfg.AdminPort = 17500
	}

	frplog.InitLogger("console", "info", 3, true)

	adminUser := "cfremote"
	adminPass := randomHexToken(16)

	svrCfg := &v1.ServerConfig{
		BindAddr: "0.0.0.0",
		BindPort: cfg.BindPort,
		Auth: v1.AuthServerConfig{
			Method: v1.AuthMethodToken,
			Token:  cfg.AuthToken,
		},
		WebServer: v1.WebServerConfig{
			Addr:     "127.0.0.1",
			Port:     cfg.AdminPort,
			User:     adminUser,
			Password: adminPass,
		},
	}
	svrCfg.Complete()

	svr, err := frpserver.NewService(svrCfg)
	if err != nil {
		return nil, err
	}

	ctx, cancel := context.WithCancel(context.Background())
	go svr.Run(ctx)

	log.Printf("[FRPS] Embedded frps listening on 0.0.0.0:%d (TCP/UDP/STCP/XTCP, internal-api=127.0.0.1:%d)", cfg.BindPort, cfg.AdminPort)

	return &EmbeddedFRPS{
		cfg:       cfg,
		adminUser: adminUser,
		adminPass: adminPass,
		svr:       svr,
		cancel:    cancel,
		httpCli:   &http.Client{Timeout: 2 * time.Second},
	}, nil
}

func (f *EmbeddedFRPS) Close() error {
	if f == nil {
		return nil
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.cancel != nil {
		f.cancel()
		f.cancel = nil
	}
	if f.svr != nil {
		err := f.svr.Close()
		f.svr = nil
		return err
	}
	return nil
}

func (f *EmbeddedFRPS) fetchAdminJSON(path string, out interface{}) error {
	url := fmt.Sprintf("http://127.0.0.1:%d%s", f.cfg.AdminPort, path)
	req, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	req.SetBasicAuth(f.adminUser, f.adminPass)
	resp, err := f.httpCli.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		return fmt.Errorf("status %d", resp.StatusCode)
	}
	return json.NewDecoder(resp.Body).Decode(out)
}

func (f *EmbeddedFRPS) Status() FRPSStatus {
	if f == nil {
		return FRPSStatus{Enabled: false, Embedded: true, Proxies: []FRPSProxyInfo{}}
	}
	st := FRPSStatus{
		Enabled:  true,
		Embedded: true,
		BindPort: f.cfg.BindPort,
		Proxies:  []FRPSProxyInfo{},
	}

	var info struct {
		Version         string `json:"version"`
		ClientCounts    int64  `json:"clientCounts"`
		CurConns        int64  `json:"curConns"`
		TotalTrafficIn  int64  `json:"totalTrafficIn"`
		TotalTrafficOut int64  `json:"totalTrafficOut"`
	}
	if err := f.fetchAdminJSON("/api/serverinfo", &info); err != nil {
		st.Error = err.Error()
		return st
	}
	st.Version = info.Version
	st.ClientCounts = info.ClientCounts
	st.CurConns = info.CurConns
	st.TotalTrafficIn = info.TotalTrafficIn
	st.TotalTrafficOut = info.TotalTrafficOut

	for _, pType := range []string{"tcp", "udp", "xtcp", "stcp"} {
		var resp struct {
			Proxies []struct {
				Name            string `json:"name"`
				Status          string `json:"status"`
				CurConns        int64  `json:"curConns"`
				TodayTrafficIn  int64  `json:"todayTrafficIn"`
				TodayTrafficOut int64  `json:"todayTrafficOut"`
				LastStartTime   string `json:"lastStartTime"`
				Conf            struct {
					RemotePort int `json:"remotePort"`
				} `json:"conf"`
			} `json:"proxies"`
		}
		if err := f.fetchAdminJSON("/api/proxy/"+pType, &resp); err == nil {
			for _, p := range resp.Proxies {
				st.Proxies = append(st.Proxies, FRPSProxyInfo{
					Name:            p.Name,
					Type:            pType,
					Status:          p.Status,
					CurConns:        p.CurConns,
					TodayTrafficIn:  p.TodayTrafficIn,
					TodayTrafficOut: p.TodayTrafficOut,
					LastStartTime:   p.LastStartTime,
					RemotePort:      p.Conf.RemotePort,
				})
			}
		}
	}
	return st
}
