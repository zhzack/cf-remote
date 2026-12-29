import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { Env, UserSession } from './types';
import { authRouter } from './routes/auth';
import { devicesRouter } from './routes/devices';
import { installRouter } from './routes/install';
import { relaysRouter } from './routes/relays';
import { servicesRouter, handleSubdomainServiceProxy } from './routes/services';
import { forwardsRouter } from './routes/forwards';
import { tokensRouter } from './routes/tokens';
import { agentApiRouter } from './routes/agentApi';
import { getActiveRelayConfig } from './relayResolver';
import { base64UrlToBytes } from './crypto';
export { EdgeRelay } from './durable/EdgeRelay';

const app = new Hono<{ Bindings: Env; Variables: { user: UserSession; token: string } }>();

function isAllowedCorsOrigin(origin: string, rootDomain: string): boolean {
  if (!origin) return false;
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) return true;
  const escapedRoot = rootDomain.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const domainRe = new RegExp(`^https://(?:remote|[rs]-[a-z0-9-]+)\\.${escapedRoot}$`, 'i');
  return domainRe.test(origin);
}

app.use(
  '*',
  cors({
    origin: (origin, c) => {
      const rootDomain = (c.env.ROOT_DOMAIN || 'b1uegrey.xyz').toLowerCase();
      return isAllowedCorsOrigin(origin, rootDomain) ? origin : null;
    },
    credentials: true,
    allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization', 'X-Device-Id', 'X-Device-Secret', 'X-Sync-Secret'],
  })
);

let schemaReady = false;
async function ensureSchema(db: D1Database) {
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

// Helper: constant-time verify HMAC-SHA256 compact ticket for CF Edge DO emergency WebSocket endpoints
async function verifyCompactTicket(token: string, secret: string): Promise<any | null> {
  try {
    if (!token || !secret) return null;
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [payloadB64, sigB64] = parts;
    if (!payloadB64 || !sigB64) return null;
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
      'raw',
      enc.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify']
    );
    const sigBytes = base64UrlToBytes(sigB64);
    const valid = await crypto.subtle.verify('HMAC', key, sigBytes, enc.encode(payloadB64));
    if (!valid) return null;
    const payloadBytes = base64UrlToBytes(payloadB64);
    const payload = JSON.parse(new TextDecoder().decode(payloadBytes));
    if (!payload || typeof payload !== 'object') return null;
    if (!payload.exp || payload.exp <= Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

// Subdomain router: s-<slug>.b1uegrey.xyz -> local service reverse proxy
app.use('*', async (c, next) => {
  await ensureSchema(c.env.DB);
  const host = (c.req.header('host') || '').split(':')[0].toLowerCase();
  const rootDomain = (c.env.ROOT_DOMAIN || 'b1uegrey.xyz').toLowerCase();

  if (host.endsWith('.' + rootDomain)) {
    const sub = host.slice(0, -(rootDomain.length + 1));
    if (sub.startsWith('s-') && sub.length > 2) {
      return handleSubdomainServiceProxy(c, sub.slice(2));
    }
  }
  await next();
});

// Public installer scripts & dual-source binary downloads
app.route('/', installRouter);

// Health endpoint
app.get('/api/health', async (c) => {
  const origin = new URL(c.req.url).origin;
  const active = await getActiveRelayConfig(c.env, origin);
  let relayHealth: any = { ok: false };
  if (!active.isFallbackDO) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3000);
      const res = await fetch(`${active.httpUrl}/health`, { signal: controller.signal });
      clearTimeout(timer);
      if (res.ok) relayHealth = await res.json();
    } catch {}
  }

  let edgeDoHealth: any = { ok: false };
  try {
    const stub = c.env.EDGE_RELAY.get(c.env.EDGE_RELAY.idFromName('global'));
    const r = await stub.fetch('https://edge-relay/health');
    if (r.ok) edgeDoHealth = await r.json();
  } catch {}

  return c.json({
    ok: true,
    active_relay: active.name,
    relay: relayHealth,
    edge_do: edgeDoHealth,
    relay_ws_url: active.wsUrl,
    turn_host: active.turnHost,
  });
});

// CF Edge DO Emergency WebSocket routes (used automatically when all ECS nodes are unreachable)
app.get('/api/edge-ws/:role', async (c) => {
  const role = c.req.param('role');
  const token = c.req.query('token') || '';
  const active = await getActiveRelayConfig(c.env, new URL(c.req.url).origin);
  const ticket = await verifyCompactTicket(token, active.relaySecret);
  if (!ticket) return c.text('unauthorized', 401);

  const stub = c.env.EDGE_RELAY.get(c.env.EDGE_RELAY.idFromName('global'));
  const targetUrl = new URL(`https://edge-relay/ws/${role}`);
  if (role === 'agent' && ticket.kind === 'agent') {
    targetUrl.searchParams.set('device_id', ticket.device_id);
    targetUrl.searchParams.set('owner_id', ticket.owner_id || '');
  } else if (role === 'client' && ticket.kind === 'client') {
    targetUrl.searchParams.set('device_id', ticket.device_id);
    targetUrl.searchParams.set('session_id', ticket.session_id);
    targetUrl.searchParams.set('user_id', ticket.user_id || '');
    targetUrl.searchParams.set('mode', ticket.mode || 'full');
    targetUrl.searchParams.set('ice', JSON.stringify(ticket.ice_servers || []));
  } else if (role === 'ssh-tcp' && ticket.kind === 'ssh_tcp') {
    const requestedPort = parseInt(c.req.query('port') || '22', 10) || 22;
    if (requestedPort < 1 || requestedPort > 65535) {
      return c.text('invalid port', 400);
    }
    const signedPort = typeof ticket.port === 'number' ? ticket.port : parseInt(String(ticket.port || 0), 10) || 0;
    if (signedPort > 0 && requestedPort !== signedPort) {
      return c.text('port mismatch', 403);
    }
    targetUrl.searchParams.set('device_id', ticket.device_id);
    targetUrl.searchParams.set('port', String(requestedPort));
  } else {
    return c.text('invalid role or ticket kind', 403);
  }

  return stub.fetch(new Request(targetUrl.toString(), c.req.raw));
});

app.route('/api/auth', authRouter);
app.route('/api/devices', devicesRouter);
app.route('/api/relays', relaysRouter);
app.route('/api/services', servicesRouter);
app.route('/api/forwards', forwardsRouter);
app.route('/api/tokens', tokensRouter);
app.route('/api/agent-api', agentApiRouter);

app.all('*', async (c) => {
  if (c.env.ASSETS) {
    return c.env.ASSETS.fetch(c.req.raw);
  }
  return c.text('Not Found', 404);
});

export default app;
