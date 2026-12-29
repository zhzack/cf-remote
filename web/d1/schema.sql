CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    slug TEXT UNIQUE,
    group_name TEXT DEFAULT '默认分组',
    remark TEXT DEFAULT '',
    secret_hash TEXT NOT NULL,
    os TEXT DEFAULT '',
    arch TEXT DEFAULT '',
    hostname TEXT DEFAULT '',
    ip_local TEXT DEFAULT '',
    public_ip TEXT DEFAULT '',
    lan_ips_json TEXT DEFAULT '[]',
    lan_port INTEGER DEFAULT 0,
    ssh_port INTEGER DEFAULT 22,
    has_display INTEGER DEFAULT 1,
    has_vnc INTEGER DEFAULT 0,
    has_rdp INTEGER DEFAULT 0,
    has_ffmpeg INTEGER DEFAULT 0,
    vnc_creds_enc TEXT DEFAULT '',
    ssh_creds_enc TEXT DEFAULT '',
    rdp_creds_enc TEXT DEFAULT '',
    screens_json TEXT DEFAULT '[]',
    hardware_json TEXT DEFAULT '',
    agent_version TEXT DEFAULT '',
    last_seen_at INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_devices_user ON devices(user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_devices_slug ON devices(slug);

CREATE TABLE IF NOT EXISTS pairing_codes (
    code TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    group_name TEXT DEFAULT '默认分组',
    device_slug TEXT DEFAULT '',
    expires_at INTEGER NOT NULL,
    used_at INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pairing_expires ON pairing_codes(expires_at);

CREATE TABLE IF NOT EXISTS relay_nodes (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    http_url TEXT NOT NULL,
    ws_url TEXT NOT NULL,
    turn_host TEXT DEFAULT '',
    turn_port INTEGER DEFAULT 3478,
    relay_secret TEXT NOT NULL,
    turn_secret TEXT NOT NULL,
    is_active INTEGER DEFAULT 0,
    enabled INTEGER DEFAULT 1,
    remark TEXT DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_relay_nodes_user ON relay_nodes(user_id);

CREATE TABLE IF NOT EXISTS device_services (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    slug TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    target_url TEXT NOT NULL,
    lan_url TEXT DEFAULT '',
    auth_mode TEXT DEFAULT 'sso',
    access_password TEXT DEFAULT '',
    lan_redirect INTEGER DEFAULT 1,
    enabled INTEGER DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_services_device ON device_services(device_id);
CREATE INDEX IF NOT EXISTS idx_services_user ON device_services(user_id);

CREATE TABLE IF NOT EXISTS device_port_forwards (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    name TEXT NOT NULL,
    local_host TEXT DEFAULT '127.0.0.1',
    local_port INTEGER NOT NULL,
    remote_port INTEGER UNIQUE NOT NULL,
    enabled INTEGER DEFAULT 1,
    remark TEXT DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_forwards_user ON device_port_forwards(user_id);
CREATE INDEX IF NOT EXISTS idx_forwards_device ON device_port_forwards(device_id);

CREATE TABLE IF NOT EXISTS user_settings (
    user_id TEXT PRIMARY KEY,
    webhook_url TEXT DEFAULT '',
    webhook_events TEXT DEFAULT '["pair","connect","ssh_deploy","relay_switch"]',
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_logs (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    action TEXT NOT NULL,
    mode TEXT DEFAULT '',
    client_ip TEXT DEFAULT '',
    created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_logs(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS api_tokens (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    token_prefix TEXT NOT NULL,
    scopes TEXT NOT NULL DEFAULT 'devices:read,devices:exec',
    last_used_at INTEGER DEFAULT 0,
    expires_at INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_api_tokens_user ON api_tokens(user_id);
CREATE INDEX IF NOT EXISTS idx_api_tokens_hash ON api_tokens(token_hash);
