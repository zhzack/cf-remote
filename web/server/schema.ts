let schemaReady = false;

export async function ensureSchema(db: D1Database) {
  if (schemaReady) return;
  const statements = [
    `CREATE TABLE IF NOT EXISTS devices (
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
      mac_addresses_json TEXT DEFAULT '[]',
      lan_port INTEGER DEFAULT 0,
      ssh_port INTEGER DEFAULT 22,
      has_display INTEGER DEFAULT 1,
      has_ffmpeg INTEGER DEFAULT 0,
      screens_json TEXT DEFAULT '[]',
      hardware_json TEXT DEFAULT '',
      agent_version TEXT DEFAULT '',
      last_seen_at INTEGER DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_devices_user ON devices(user_id)`,
    `CREATE TABLE IF NOT EXISTS pairing_codes (
      code TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      group_name TEXT DEFAULT '默认分组',
      device_slug TEXT DEFAULT '',
      expires_at INTEGER NOT NULL,
      used_at INTEGER DEFAULT 0,
      created_at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS relay_nodes (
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
    )`,
    `CREATE TABLE IF NOT EXISTS device_services (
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
    )`,
    `CREATE INDEX IF NOT EXISTS idx_services_device ON device_services(device_id)`,
    `CREATE INDEX IF NOT EXISTS idx_services_user ON device_services(user_id)`,
    `CREATE TABLE IF NOT EXISTS device_port_forwards (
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
    )`,
    `CREATE INDEX IF NOT EXISTS idx_forwards_user ON device_port_forwards(user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_forwards_device ON device_port_forwards(device_id)`,
    `CREATE INDEX IF NOT EXISTS idx_relay_nodes_user ON relay_nodes(user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_pairing_expires ON pairing_codes(expires_at)`,
    `CREATE TABLE IF NOT EXISTS user_settings (
      user_id TEXT PRIMARY KEY,
      webhook_url TEXT DEFAULT '',
      webhook_events TEXT DEFAULT '["pair","connect","ssh_deploy","relay_switch"]',
      updated_at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      action TEXT NOT NULL,
      mode TEXT DEFAULT '',
      client_ip TEXT DEFAULT '',
      created_at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_logs(user_id, created_at DESC)`,
    `CREATE TABLE IF NOT EXISTS api_tokens (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      token_prefix TEXT NOT NULL,
      scopes TEXT NOT NULL DEFAULT 'devices:read,devices:exec',
      last_used_at INTEGER DEFAULT 0,
      expires_at INTEGER DEFAULT 0,
      created_at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_api_tokens_user ON api_tokens(user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_api_tokens_hash ON api_tokens(token_hash)`,

    // v0.7.0 Feature 1: Folder Diff & Scheduled Sync
    `CREATE TABLE IF NOT EXISTS sync_jobs (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      src_device_id TEXT NOT NULL,
      src_path TEXT NOT NULL,
      dst_device_id TEXT NOT NULL,
      dst_path TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'one_way',
      excludes_json TEXT DEFAULT '[]',
      schedule TEXT NOT NULL DEFAULT 'manual',
      backup_trash INTEGER DEFAULT 1,
      delete_extra INTEGER DEFAULT 0,
      enabled INTEGER DEFAULT 1,
      last_run_at INTEGER DEFAULT 0,
      last_status TEXT DEFAULT '',
      last_summary TEXT DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_sync_jobs_user ON sync_jobs(user_id)`,
    `CREATE TABLE IF NOT EXISTS sync_runs (
      id TEXT PRIMARY KEY,
      job_id TEXT DEFAULT '',
      user_id TEXT NOT NULL,
      src_device_id TEXT NOT NULL,
      dst_device_id TEXT NOT NULL,
      src_path TEXT NOT NULL,
      dst_path TEXT NOT NULL,
      trigger TEXT NOT NULL DEFAULT 'manual',
      status TEXT NOT NULL DEFAULT 'running',
      files_copied INTEGER DEFAULT 0,
      files_deleted INTEGER DEFAULT 0,
      bytes_transferred INTEGER DEFAULT 0,
      transport TEXT DEFAULT '',
      duration_ms INTEGER DEFAULT 0,
      error_text TEXT DEFAULT '',
      details_json TEXT DEFAULT '[]',
      started_at INTEGER NOT NULL,
      finished_at INTEGER DEFAULT 0
    )`,
    `CREATE INDEX IF NOT EXISTS idx_sync_runs_user ON sync_runs(user_id, started_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_sync_runs_job ON sync_runs(job_id, started_at DESC)`,

    // v0.7.0 Feature 2: Fleet Clipboard Sync
    `CREATE TABLE IF NOT EXISTS clipboard_settings (
      user_id TEXT PRIMARY KEY,
      enabled INTEGER DEFAULT 0,
      device_ids_json TEXT DEFAULT '[]',
      updated_at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS clipboard_history (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      source_device_id TEXT DEFAULT '',
      source_device_name TEXT DEFAULT '',
      text_content TEXT NOT NULL,
      text_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_clipboard_history_user ON clipboard_history(user_id, created_at DESC)`,

    // v0.7.0 Feature 3: Scheduled Health Monitoring & Alerting
    `CREATE TABLE IF NOT EXISTS alert_rules (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      device_id TEXT DEFAULT '*',
      metric TEXT NOT NULL,
      threshold REAL DEFAULT 0,
      webhook_url TEXT NOT NULL,
      webhook_type TEXT DEFAULT 'generic',
      cooldown_min INTEGER DEFAULT 15,
      enabled INTEGER DEFAULT 1,
      last_triggered_at INTEGER DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_alert_rules_user ON alert_rules(user_id)`,
    `CREATE TABLE IF NOT EXISTS alert_events (
      id TEXT PRIMARY KEY,
      rule_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      device_name TEXT DEFAULT '',
      metric TEXT NOT NULL,
      value REAL DEFAULT 0,
      threshold REAL DEFAULT 0,
      message TEXT NOT NULL,
      webhook_ok INTEGER DEFAULT 0,
      webhook_status INTEGER DEFAULT 0,
      created_at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_alert_events_user ON alert_events(user_id, created_at DESC)`,

    // v0.7.0 Feature 4: Multi-Device Parallel Tasks
    `CREATE TABLE IF NOT EXISTS fleet_tasks (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      cmd TEXT NOT NULL,
      shell TEXT DEFAULT '',
      cwd TEXT DEFAULT '',
      timeout_sec INTEGER DEFAULT 30,
      device_ids_json TEXT DEFAULT '[]',
      total_count INTEGER DEFAULT 0,
      ok_count INTEGER DEFAULT 0,
      fail_count INTEGER DEFAULT 0,
      duration_ms INTEGER DEFAULT 0,
      created_at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_fleet_tasks_user ON fleet_tasks(user_id, created_at DESC)`,
    `CREATE TABLE IF NOT EXISTS fleet_task_results (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      device_name TEXT DEFAULT '',
      ok INTEGER DEFAULT 0,
      exit_code INTEGER DEFAULT -1,
      stdout TEXT DEFAULT '',
      stderr TEXT DEFAULT '',
      error_text TEXT DEFAULT '',
      duration_ms INTEGER DEFAULT 0,
      created_at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_fleet_task_results_task ON fleet_task_results(task_id)`,

    // v0.7.0 Feature 5: Temporary Guest Share Links
    `CREATE TABLE IF NOT EXISTS share_links (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      token_hash TEXT UNIQUE NOT NULL,
      token_prefix TEXT DEFAULT '',
      permission TEXT NOT NULL DEFAULT 'view',
      label TEXT DEFAULT '',
      max_uses INTEGER DEFAULT 0,
      use_count INTEGER DEFAULT 0,
      revoked INTEGER DEFAULT 0,
      expires_at INTEGER NOT NULL,
      last_used_at INTEGER DEFAULT 0,
      created_at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_share_links_user ON share_links(user_id, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_share_links_hash ON share_links(token_hash)`,
  ];

  for (const sql of statements) {
    try {
      await db.prepare(sql).run();
    } catch {}
  }

  // Safe incremental column migrations for existing cf_remote_db
  const alters = [
    `ALTER TABLE devices ADD COLUMN slug TEXT`,
    `ALTER TABLE devices ADD COLUMN public_ip TEXT DEFAULT ''`,
    `ALTER TABLE devices ADD COLUMN lan_ips_json TEXT DEFAULT '[]'`,
    `ALTER TABLE devices ADD COLUMN mac_addresses_json TEXT DEFAULT '[]'`,
    `ALTER TABLE devices ADD COLUMN lan_port INTEGER DEFAULT 0`,
    `ALTER TABLE devices ADD COLUMN ssh_port INTEGER DEFAULT 22`,
    `ALTER TABLE devices ADD COLUMN has_vnc INTEGER DEFAULT 0`,
    `ALTER TABLE devices ADD COLUMN has_rdp INTEGER DEFAULT 0`,
    `ALTER TABLE devices ADD COLUMN vnc_creds_enc TEXT DEFAULT ''`,
    `ALTER TABLE devices ADD COLUMN ssh_creds_enc TEXT DEFAULT ''`,
    `ALTER TABLE devices ADD COLUMN rdp_creds_enc TEXT DEFAULT ''`,
    `ALTER TABLE devices ADD COLUMN hardware_json TEXT DEFAULT ''`,
    `ALTER TABLE pairing_codes ADD COLUMN device_slug TEXT DEFAULT ''`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_devices_slug ON devices(slug)`,
  ];
  for (const sql of alters) {
    try {
      await db.prepare(sql).run();
    } catch {}
  }
  schemaReady = true;
}
