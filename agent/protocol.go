package main

import (
	"encoding/json"
)

var AgentVersion = "0.7.1"

type SignalMessage struct {
	Type      string          `json:"type"`
	SessionID string          `json:"session_id,omitempty"`
	DeviceID  string          `json:"device_id,omitempty"`
	ReqID     string          `json:"req_id,omitempty"`
	Payload   json.RawMessage `json:"payload,omitempty"`
	Error     string          `json:"error,omitempty"`
}

type ICEServerJSON struct {
	URLs       []string `json:"urls"`
	Username   string   `json:"username,omitempty"`
	Credential string   `json:"credential,omitempty"`
}

type SessionStartPayload struct {
	Mode       string          `json:"mode"`
	UserID     string          `json:"user_id"`
	ICEServers []ICEServerJSON `json:"ice_servers"`
	Paused     bool            `json:"paused,omitempty"`
}

type ScreenDesc struct {
	Index  int `json:"index"`
	X      int `json:"x"`
	Y      int `json:"y"`
	Width  int `json:"width"`
	Height int `json:"height"`
}

type GPUInfo struct {
	Name    string  `json:"name"`
	VRAMMB  int     `json:"vram_mb,omitempty"`
	UtilPct float64 `json:"util_pct,omitempty"`
}

type HardwareInfo struct {
	CPUModel    string    `json:"cpu_model"`
	CPUCores    int       `json:"cpu_cores"`
	CPUUsagePct float64   `json:"cpu_usage_pct"`
	MemTotalMB  int       `json:"mem_total_mb"`
	MemUsedMB   int       `json:"mem_used_mb"`
	DiskTotalGB int       `json:"disk_total_gb"`
	DiskUsedGB  int       `json:"disk_used_gb"`
	UptimeSec   int64     `json:"uptime_sec"`
	GPUs        []GPUInfo `json:"gpus,omitempty"`
}

type SysInfo struct {
	Hostname     string        `json:"hostname"`
	OS           string        `json:"os"`
	Arch         string        `json:"arch"`
	CPUCores     int           `json:"cpu_cores"`
	IPLocal      string        `json:"ip_local"`
	LANIPs       []string      `json:"lan_ips"`
	MACAddresses []string      `json:"mac_addresses,omitempty"`
	LANPort      int           `json:"lan_port"`
	SSHPort      int           `json:"ssh_port"`
	HasVNC       bool          `json:"has_vnc"`
	HasRDP       bool          `json:"has_rdp"`
	HasDisplay   bool          `json:"has_display"`
	Screens      []ScreenDesc  `json:"screens"`
	HasFFmpeg    bool          `json:"has_ffmpeg"`
	AgentVersion string        `json:"agent_version"`
	Hardware     *HardwareInfo `json:"hardware,omitempty"`
}

type ControlMessage struct {
	T         string   `json:"t,omitempty"`
	Type      string   `json:"type,omitempty"`
	Mode      string   `json:"mode,omitempty"`
	Codec     string   `json:"codec,omitempty"`
	FPS       int      `json:"fps,omitempty"`
	Quality   int      `json:"quality,omitempty"`
	Scale     float64  `json:"scale,omitempty"`
	IdleSave  *bool    `json:"idle_save,omitempty"`
	TextSharp *bool    `json:"text_sharp,omitempty"`
	Display   *int     `json:"display,omitempty"`
	Enabled   *bool    `json:"enabled,omitempty"`
	Paused    *bool    `json:"paused,omitempty"`
	Width     int      `json:"width,omitempty"`
	Height    int      `json:"height,omitempty"`
	Restore   bool     `json:"restore,omitempty"`
	X         float64  `json:"x,omitempty"`
	Y         float64  `json:"y,omitempty"`
	Btn       string   `json:"btn,omitempty"`
	Down      bool     `json:"down,omitempty"`
	DX        int      `json:"dx,omitempty"`
	DY        int      `json:"dy,omitempty"`
	Code      string   `json:"code,omitempty"`
	Key       string   `json:"key,omitempty"`
	Ctrl      bool     `json:"ctrl,omitempty"`
	Alt       bool     `json:"alt,omitempty"`
	Shift     bool     `json:"shift,omitempty"`
	Meta      bool     `json:"meta,omitempty"`
	Keys      []string `json:"keys,omitempty"`
	Text      string   `json:"text,omitempty"`
	TS        int64    `json:"ts,omitempty"`
}

type TerminalMessage struct {
	T          string `json:"t"` // open | open_ssh | in | resize | close | out | exit
	Cols       int    `json:"cols,omitempty"`
	Rows       int    `json:"rows,omitempty"`
	Shell      string `json:"shell,omitempty"`
	Host       string `json:"host,omitempty"`
	Port       int    `json:"port,omitempty"`
	User       string `json:"user,omitempty"`
	Password   string `json:"password,omitempty"`
	PrivateKey string `json:"private_key,omitempty"`
	Data       string `json:"data,omitempty"`
	B64        bool   `json:"b64,omitempty"`
	Code       int    `json:"code,omitempty"`
}

type VideoConfig struct {
	Mode      string  `json:"mode"`
	Codec     string  `json:"codec,omitempty"`
	FPS       int     `json:"fps"`
	Quality   int     `json:"quality"`
	Scale     float64 `json:"scale"`
	Display   int     `json:"display"`
	Enabled   bool    `json:"enabled"`
	Paused    bool    `json:"paused"`
	IdleSave  bool    `json:"idle_save,omitempty"`
	TextSharp bool    `json:"text_sharp,omitempty"`
}

func DefaultVideoConfig() VideoConfig {
	return VideoConfig{
		Mode:    "auto",
		Codec:   "auto",
		FPS:     15,
		Quality: 60,
		Scale:   0.75,
		Display: 0,
		Enabled: true,
		Paused:  false,
	}
}
