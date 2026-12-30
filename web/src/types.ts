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
  mac_addresses?: string[];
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
  mode: 'full' | 'terminal' | 'ssh' | 'view';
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

// --- v0.7.0 Feature Expansion Types ---

export interface SyncJob {
  id: string;
  name: string;
  src_device_id: string;
  src_device_name?: string;
  src_path: string;
  dst_device_id: string;
  dst_device_name?: string;
  dst_path: string;
  mode: 'one_way' | 'two_way';
  excludes: string[];
  schedule: 'manual' | '15m' | '30m' | '1h' | '6h' | '12h' | 'daily';
  backup_trash: boolean;
  delete_extra: boolean;
  enabled: boolean;
  last_run_at?: number;
  last_status?: string;
  last_summary?: string;
  created_at?: number;
  updated_at?: number;
}

export interface SyncDiffItem {
  rel: string;
  status: 'only_src' | 'only_dst' | 'src_newer' | 'dst_newer' | 'conflict';
  src_size?: number;
  dst_size?: number;
  src_mtime?: number;
  dst_mtime?: number;
  src_sha256?: string;
  dst_sha256?: string;
  is_dir: boolean;
}

export interface SyncDiffResult {
  src_root: string;
  dst_root: string;
  src_count: number;
  dst_count: number;
  same_count: number;
  items: SyncDiffItem[];
}

export interface SyncRun {
  id: string;
  job_id?: string;
  job_name?: string;
  src_device_id: string;
  src_device_name?: string;
  src_path: string;
  dst_device_id: string;
  dst_device_name?: string;
  dst_path: string;
  direction?: string;
  status: string;
  copied_count?: number;
  deleted_count?: number;
  skipped_count?: number;
  error_count?: number;
  bytes_transferred?: number;
  route?: string;
  duration_ms?: number;
  summary?: string;
  error?: string;
  started_at?: number;
  finished_at?: number;
  created_at: number;
}

export interface ClipboardItem {
  id: string;
  text: string;
  source_device_id?: string;
  source_device_name?: string;
  target_device_ids?: string[];
  created_at: number;
}

export interface AlertRule {
  id: string;
  name: string;
  metric: 'offline' | 'cpu' | 'mem' | 'disk';
  threshold: number;
  device_id?: string;
  device_name?: string;
  webhook_type: 'feishu' | 'wecom' | 'dingtalk' | 'telegram' | 'generic';
  webhook_url: string;
  cooldown_minutes: number;
  enabled: boolean;
  last_triggered_at?: number;
  created_at?: number;
}

export interface AlertEvent {
  id: string;
  rule_id?: string;
  rule_name?: string;
  device_id?: string;
  device_name?: string;
  metric?: string;
  value?: number;
  threshold?: number;
  message: string;
  webhook_ok?: boolean;
  webhook_error?: string;
  created_at: number;
}

export interface FleetTaskResult {
  device_id: string;
  device_name?: string;
  ok?: boolean;
  status?: string;
  exit_code?: number;
  stdout?: string;
  stderr?: string;
  error?: string;
  duration_ms?: number;
}

export interface FleetTask {
  id: string;
  name?: string;
  cmd: string;
  shell?: string;
  cwd?: string;
  device_ids: string[];
  timeout_sec?: number;
  status?: string;
  results: FleetTaskResult[];
  created_at: number;
  finished_at?: number;
}

export interface ShareLinkItem {
  id: string;
  token?: string;
  share_url?: string;
  device_id: string;
  device_name?: string;
  permission: 'view' | 'control';
  label?: string;
  max_uses?: number;
  uses_count?: number;
  use_count?: number;
  revoked?: boolean;
  expires_at: number;
  created_at: number;
}

export interface PublicShareInfo {
  ok: boolean;
  device_name: string;
  device_os: string;
  permission: 'view' | 'control';
  expires_at: number;
  online: boolean;
  label?: string;
  error?: string;
}
