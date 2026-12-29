export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  EDGE_RELAY: DurableObjectNamespace;
  JWT_SECRET?: string;
  VAULT_SECRET?: string;
  CI_SYNC_SECRET?: string;
  DEV_LOCAL_LOGIN?: string;
  ROOT_DOMAIN?: string;
  AUTH_URL?: string;
  GITHUB_REPO?: string;
  RELAY_HTTP_URL?: string;
  RELAY_WS_URL?: string;
  DIRECT_WS_URL?: string;
  DIRECT_TLS_WS_URL?: string;
  DIRECT_TLS_PIN?: string;
  TURN_HOST?: string;
  TURN_PORT?: string;
  RELAY_SECRET?: string;
  TURN_SECRET?: string;
}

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

export interface ApiTokenRow {
  id: string;
  user_id: string;
  name: string;
  token_hash: string;
  token_prefix: string;
  scopes: string;
  last_used_at: number;
  expires_at: number;
  created_at: number;
}

export interface DeviceRow {
  id: string;
  user_id: string;
  name: string;
  slug: string | null;
  group_name: string;
  remark: string;
  secret_hash: string;
  os: string;
  arch: string;
  hostname: string;
  ip_local: string;
  public_ip: string;
  lan_ips_json: string;
  lan_port: number;
  ssh_port: number;
  has_display: number;
  has_vnc: number;
  has_rdp: number;
  has_ffmpeg: number;
  vnc_creds_enc?: string;
  ssh_creds_enc?: string;
  rdp_creds_enc?: string;
  screens_json: string;
  hardware_json?: string;
  agent_version: string;
  last_seen_at: number;
  created_at: number;
  updated_at: number;
}

export interface RelayNodeRow {
  id: string;
  user_id: string;
  name: string;
  http_url: string;
  ws_url: string;
  turn_host: string;
  turn_port: number;
  relay_secret: string;
  turn_secret: string;
  is_active: number;
  enabled: number;
  remark: string;
  created_at: number;
  updated_at: number;
}

export interface DeviceServiceRow {
  id: string;
  user_id: string;
  device_id: string;
  slug: string;
  name: string;
  target_url: string;
  lan_url: string;
  auth_mode: string;
  access_password: string;
  lan_redirect: number;
  enabled: number;
  created_at: number;
  updated_at: number;
}

export interface DevicePortForwardRow {
  id: string;
  user_id: string;
  device_id: string;
  name: string;
  local_host: string;
  local_port: number;
  remote_port: number;
  enabled: number;
  remark: string;
  created_at: number;
  updated_at: number;
}

export interface SysInfoPayload {
  hostname?: string;
  os?: string;
  arch?: string;
  cpu_cores?: number;
  ip_local?: string;
  lan_ips?: string[];
  lan_port?: number;
  ssh_port?: number;
  has_display?: boolean;
  has_vnc?: boolean;
  has_rdp?: boolean;
  has_ffmpeg?: boolean;
  screens?: ScreenDesc[];
  hardware?: HardwareInfo;
  agent_version?: string;
}
