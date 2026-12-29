export interface UserSession {
  id: string;
  username: string;
  nickname: string;
  role: string;
  status: string;
  allowedApps: string[];
}

export interface ScreenDesc {
  index: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface GPUInfo {
  name: string;
  vram_mb?: number;
  util_pct?: number;
}

export interface HardwareInfo {
  cpu_model: string;
  cpu_cores: number;
  cpu_usage_pct: number;
  mem_total_mb: number;
  mem_used_mb: number;
  disk_total_gb: number;
  disk_used_gb: number;
  uptime_sec: number;
  gpus: GPUInfo[];
}

export interface ApiTokenItem {
  id: string;
  name: string;
  token_prefix: string;
  scopes: string[];
  last_used_at: number;
  expires_at: number;
  created_at: number;
}

export interface DeviceItem {
  id: string;
  name: string;
  slug: string;
  domain: string;
  group_name: string;
  remark: string;
  os: string;
  arch: string;
  hostname: string;
  ip_local: string;
  lan_ips: string[];
  lan_port: number;
  ssh_port: number;
  ip_public: string;
  same_lan_hint: boolean;
  has_display: boolean;
  has_vnc?: boolean;
  has_rdp?: boolean;
  has_saved_vnc_creds?: boolean;
  has_saved_ssh_creds?: boolean;
  has_saved_rdp_creds?: boolean;
  has_ffmpeg: boolean;
  screens: ScreenDesc[];
  cpu_cores: number;
  hardware?: HardwareInfo | null;
  agent_version: string;
  service_count: number;
  online: boolean;
  via_edge_do?: boolean;
  connected_at: number;
  last_seen_at: number;
  created_at: number;
}

export interface PairCodeResponse {
  code: string;
  group_name: string;
  expires_at: number;
  control_url: string;
  commands: {
    windows: string;
    macos: string;
    linux: string;
    windows_fg: string;
    unix_fg: string;
  };
}

export interface ConnectTicketResponse {
  session_id: string;
  relay_ws_url: string;
  via_edge_do?: boolean;
  token: string;
  ice_servers: RTCIceServer[];
  mode: 'full' | 'terminal' | 'ssh';
  device: {
    id: string;
    name: string;
    slug?: string;
    os: string;
    arch: string;
    hostname: string;
    ssh_port?: number;
    has_display: boolean;
    screens?: ScreenDesc[];
  };
}

export interface VNCTicketResponse {
  ws_url: string;
  port: number;
  via_edge_do?: boolean;
  rtc?: {
    session_id: string;
    relay_ws_url: string;
    token: string;
    ice_servers: RTCIceServer[];
  };
  device: {
    id: string;
    name: string;
    slug?: string;
    os: string;
    arch: string;
    hostname: string;
  };
}

export interface RDPTicketResponse {
  ws_url: string;
  cfremote_uri: string;
  port: number;
  lan_ip: string;
  lan_ips: string[];
  domain: string;
  tcp_proxy_cmd: string;
  via_edge_do?: boolean;
  device: {
    id: string;
    name: string;
    slug?: string;
    os: string;
    arch: string;
    hostname: string;
  };
}

export interface WebRDPTicketResponse {
  ws_url: string;
  offer_url: string;
  port: number;
  ice_servers: RTCIceServer[];
  device: {
    id: string;
    name: string;
    slug?: string;
    os: string;
    arch: string;
    hostname: string;
  };
}

export interface RelayNodeItem {
  id: string;
  name: string;
  http_url: string;
  ws_url: string;
  turn_host: string;
  turn_port: number;
  is_active: boolean;
  enabled: boolean;
  remark: string;
  bootstrap_cmd: string;
  health: {
    ok: boolean;
    latency_ms: number;
    online_agents?: number;
    turn_enabled?: boolean;
    cached_files?: string[];
  };
  created_at: number;
}

export interface DeviceServiceItem {
  id: string;
  device_id: string;
  device_name: string;
  slug: string;
  domain: string;
  url: string;
  name: string;
  target_url: string;
  lan_url: string;
  device_lan_ip: string;
  device_lan_port: number;
  same_lan_hint: boolean;
  auth_mode: 'sso' | 'password' | 'public';
  has_password: boolean;
  lan_redirect: boolean;
  enabled: boolean;
  created_at: number;
}

export interface AuditLogItem {
  id: string;
  device_id: string;
  device_name?: string;
  action: string;
  mode: string;
  client_ip: string;
  created_at: number;
}
