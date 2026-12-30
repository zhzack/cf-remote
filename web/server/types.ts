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
  mac_addresses_json?: string;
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
  mac_addresses?: string[];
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

export interface SyncJobRow {
  id: string;
  user_id: string;
  name: string;
  src_device_id: string;
  src_path: string;
  dst_device_id: string;
  dst_path: string;
  mode: string;
  excludes_json: string;
  schedule: string;
  backup_trash: number;
  delete_extra: number;
  enabled: number;
  last_run_at: number;
  last_status: string;
  last_summary: string;
  created_at: number;
  updated_at: number;
}

export interface SyncRunRow {
  id: string;
  job_id: string;
  user_id: string;
  src_device_id: string;
  dst_device_id: string;
  src_path: string;
  dst_path: string;
  trigger: string;
  status: string;
  files_copied: number;
  files_deleted: number;
  bytes_transferred: number;
  transport: string;
  duration_ms: number;
  error_text: string;
  details_json: string;
  started_at: number;
  finished_at: number;
}

export interface ClipboardSettingsRow {
  user_id: string;
  enabled: number;
  device_ids_json: string;
  updated_at: number;
}

export interface ClipboardHistoryRow {
  id: string;
  user_id: string;
  source_device_id: string;
  source_device_name: string;
  text_content: string;
  text_hash: string;
  created_at: number;
}

export interface AlertRuleRow {
  id: string;
  user_id: string;
  name: string;
  device_id: string;
  metric: string;
  threshold: number;
  webhook_url: string;
  webhook_type: string;
  cooldown_min: number;
  enabled: number;
  last_triggered_at: number;
  created_at: number;
  updated_at: number;
}

export interface AlertEventRow {
  id: string;
  rule_id: string;
  user_id: string;
  device_id: string;
  device_name: string;
  metric: string;
  value: number;
  threshold: number;
  message: string;
  webhook_ok: number;
  webhook_status: number;
  created_at: number;
}

export interface FleetTaskRow {
  id: string;
  user_id: string;
  name: string;
  cmd: string;
  shell: string;
  cwd: string;
  timeout_sec: number;
  device_ids_json: string;
  total_count: number;
  ok_count: number;
  fail_count: number;
  duration_ms: number;
  created_at: number;
}

export interface FleetTaskResultRow {
  id: string;
  task_id: string;
  device_id: string;
  device_name: string;
  ok: number;
  exit_code: number;
  stdout: string;
  stderr: string;
  error_text: string;
  duration_ms: number;
  created_at: number;
}

export interface ShareLinkRow {
  id: string;
  user_id: string;
  device_id: string;
  token_hash: string;
  token_prefix: string;
  permission: string;
  label: string;
  max_uses: number;
  use_count: number;
  revoked: number;
  expires_at: number;
  last_used_at: number;
  created_at: number;
}
