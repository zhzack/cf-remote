import { Hono } from 'hono';
import { Env, UserSession, RelayNodeRow } from '../types';
import { requireAuth } from '../auth';
import { randomHex, timingSafeEqualStr } from '../crypto';
import { getActiveRelayConfig } from '../relayResolver';
import { dispatchUserWebhook } from '../webhook';

export const relaysRouter = new Hono<{ Bindings: Env; Variables: { user: UserSession; token: string } }>();

function isValidPublicHttpsWebhookUrl(raw: string): boolean {
  if (!raw) return true;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) return false;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return false;
  }
  // Reject IPv4 loopback, private, link-local, unspecified, or numeric/hex obfuscated IPs
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) return false;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const [a, b] = [parseInt(ipv4[1], 10), parseInt(ipv4[2], 10)];
    if (a === 0 || a === 10 || a === 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
  }
  // Reject IPv6 loopback, unspecified, link-local, ULA, and IPv4-mapped addresses
  if (host.includes(':')) {
    if (
      host === '::1' ||
      host === '::' ||
      /^0+:0+:0+:0+:0+:0+:0+:[01]$/.test(host) ||
      host.startsWith('fe80:') ||
      host.startsWith('fc') ||
      host.startsWith('fd') ||
      host.startsWith('::ffff:')
    ) {
      return false;
    }
  }
  return true;
}

async function ensureDefaultNodeSeeded(env: Env, userId: string) {
  const existing = await env.DB.prepare('SELECT COUNT(*) as cnt FROM relay_nodes').first<{ cnt: number }>();
  if (existing && existing.cnt > 0) return;

  if (env.RELAY_HTTP_URL && env.RELAY_WS_URL) {
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO relay_nodes
       (id, user_id, name, http_url, ws_url, turn_host, turn_port, relay_secret, turn_secret, is_active, enabled, remark, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?)`
    )
      .bind(
        'rly_default',
        userId,
        '阿里云国内主 ECS',
        env.RELAY_HTTP_URL.replace(/\/+$/, ''),
        env.RELAY_WS_URL.replace(/\/+$/, ''),
        env.TURN_HOST || '',
        parseInt(env.TURN_PORT || '3478', 10) || 3478,
        env.RELAY_SECRET || 'rc_dev_relay_secret_change_me',
        env.TURN_SECRET || 'rc_dev_turn_secret_change_me',
        '初始化默认节点（可随时新增新 ECS 一键切换）',
        now,
        now
      )
      .run();
  }
}

async function probeRelayHealth(httpUrl: string): Promise<{ ok: boolean; latency_ms: number; online_agents?: number; turn_enabled?: boolean; cached_files?: string[] }> {
  const start = Date.now();
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    const res = await fetch(`${httpUrl.replace(/\/+$/, '')}/health`, { signal: controller.signal });
    clearTimeout(timer);
    const latency = Date.now() - start;
    if (!res.ok) return { ok: false, latency_ms: latency };
    const data: any = await res.json();
    return {
      ok: Boolean(data.ok),
      latency_ms: latency,
      online_agents: data.online_agents ?? 0,
      turn_enabled: Boolean(data.turn_enabled),
      cached_files: data.cached_files || [],
    };
  } catch {
    return { ok: false, latency_ms: Date.now() - start };
  }
}

// 1. List ECS relay nodes (user's own nodes, or all nodes for admin) with live health checks + CF DO emergency status
relaysRouter.get('/', requireAuth, async (c) => {
  const user = c.get('user');
  const isAdmin = user.role === 'admin';
  await ensureDefaultNodeSeeded(c.env, user.id);

  const rows = isAdmin
    ? await c.env.DB.prepare('SELECT * FROM relay_nodes ORDER BY is_active DESC, created_at ASC').all<RelayNodeRow>()
    : await c.env.DB.prepare('SELECT * FROM relay_nodes WHERE user_id = ? ORDER BY is_active DESC, created_at ASC')
        .bind(user.id)
        .all<RelayNodeRow>();
  const origin = new URL(c.req.url).origin;

  const nodes = await Promise.all(
    (rows.results || []).map(async (r) => {
      const health = await probeRelayHealth(r.http_url);
      return {
        id: r.id,
        name: r.name,
        http_url: r.http_url,
        ws_url: r.ws_url,
        turn_host: r.turn_host,
        turn_port: r.turn_port,
        is_active: r.is_active === 1,
        enabled: r.enabled === 1,
        remark: r.remark || '',
        health,
        bootstrap_cmd: `curl -fsSL "${origin}/install-relay.sh?relay_secret=***&turn_secret=***&public_ip=${encodeURIComponent(r.turn_host || '')}&turn_port=${r.turn_port}" | sudo bash`,
        created_at: r.created_at,
      };
    })
  );

  // Also query CF Edge DO emergency relay stats
  let edgeDoHealth: any = { ok: false, online_agents: 0 };
  try {
    const id = c.env.EDGE_RELAY.idFromName('global');
    const stub = c.env.EDGE_RELAY.get(id);
    const res = await stub.fetch('https://edge-relay/health');
    if (res.ok) edgeDoHealth = await res.json();
  } catch {}

  return c.json({
    nodes,
    edge_do: edgeDoHealth,
  });
});

// 2. Add a new ECS relay node
relaysRouter.post('/', requireAuth, async (c) => {
  const user = c.get('user');
  const body = await c.req.json().catch(() => null);
  if (!body || !body.name || !body.http_url) {
    return c.json({ error: '请填写节点名称与 HTTPS 地址' }, 400);
  }

  const httpUrl = String(body.http_url).trim().replace(/\/+$/, '');
  const wsUrl = (body.ws_url ? String(body.ws_url).trim() : httpUrl.replace(/^http/, 'ws')).replace(/\/+$/, '');
  const turnHost = String(body.turn_host || '').trim();
  const turnPort = parseInt(String(body.turn_port || 3478), 10) || 3478;
  const relaySecret = String(body.relay_secret || '').trim() || 'rc_rly_' + randomHex(16);
  const turnSecret = String(body.turn_secret || '').trim() || 'rc_trn_' + randomHex(16);
  const remark = String(body.remark || '').trim().slice(0, 200);
  const id = 'rly_' + randomHex(6);
  const now = Date.now();

  await c.env.DB.prepare(
    `INSERT INTO relay_nodes
     (id, user_id, name, http_url, ws_url, turn_host, turn_port, relay_secret, turn_secret, is_active, enabled, remark, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?)`
  )
    .bind(id, user.id, String(body.name).trim(), httpUrl, wsUrl, turnHost, turnPort, relaySecret, turnSecret, remark, now, now)
    .run();

  const origin = new URL(c.req.url).origin;
  return c.json({
    id,
    relay_secret: relaySecret,
    turn_secret: turnSecret,
    bootstrap_cmd: `curl -fsSL "${origin}/install-relay.sh?relay_secret=${encodeURIComponent(relaySecret)}&turn_secret=${encodeURIComponent(turnSecret)}&public_ip=${encodeURIComponent(turnHost)}&turn_port=${turnPort}" | sudo bash`,
  });
});

// 3. Activate a relay node & trigger hot-migration of all online agents
relaysRouter.post('/:id/activate', requireAuth, async (c) => {
  const user = c.get('user');
  const isAdmin = user.role === 'admin';
  const id = c.req.param('id');

  const target = await c.env.DB.prepare('SELECT * FROM relay_nodes WHERE id = ?').bind(id).first<RelayNodeRow>();
  if (!target) return c.json({ error: '中继节点不存在' }, 404);
  if (!isAdmin && target.user_id !== user.id) {
    return c.json({ error: '无权操作该中继节点' }, 403);
  }

  const prev = await getActiveRelayConfig(c.env);
  const now = Date.now();

  const deactivateStmt = isAdmin
    ? c.env.DB.prepare('UPDATE relay_nodes SET is_active = 0, updated_at = ?').bind(now)
    : c.env.DB.prepare('UPDATE relay_nodes SET is_active = 0, updated_at = ? WHERE user_id = ?').bind(now, user.id);

  await c.env.DB.batch([
    deactivateStmt,
    c.env.DB.prepare('UPDATE relay_nodes SET is_active = 1, enabled = 1, updated_at = ? WHERE id = ?').bind(now, id),
  ]);

  // Ask previous relay node to instruct online agents to reconnect to the new active node
  let notified = 0;
  if (prev && prev.id !== id && !prev.isFallbackDO) {
    try {
      const res = await fetch(`${prev.httpUrl}/internal/switch-relay`, {
        method: 'POST',
        headers: { 'X-Relay-Secret': prev.relaySecret },
      });
      if (res.ok) {
        const d: any = await res.json();
        notified = d.notified || 0;
      }
    } catch {}
  }

  c.executionCtx.waitUntil(
    dispatchUserWebhook(c.env, user.id, 'relay_switch', {
      new_node: target.name,
      ws_url: target.ws_url,
      turn_host: target.turn_host,
      notified_agents: notified,
    })
  );

  return c.json({ success: true, notified_agents: notified });
});

// 4. Trigger binary cache sync from GitHub Releases on a specific ECS node
relaysRouter.post('/:id/sync-release', requireAuth, async (c) => {
  const user = c.get('user');
  const isAdmin = user.role === 'admin';
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const node = await c.env.DB.prepare('SELECT * FROM relay_nodes WHERE id = ?').bind(id).first<RelayNodeRow>();
  if (!node) return c.json({ error: '节点不存在' }, 404);
  if (!isAdmin && node.user_id !== user.id) {
    return c.json({ error: '无权操作该中继节点' }, 403);
  }

  const origin = new URL(c.req.url).origin;
  try {
    const res = await fetch(`${node.http_url.replace(/\/+$/, '')}/internal/sync-release`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Relay-Secret': node.relay_secret,
      },
      body: JSON.stringify({ tag: body.tag || 'latest', control_url: origin }),
    });
    const data: any = await res.json().catch(() => ({ ok: false, error: 'Invalid relay response' }));
    if (!res.ok) return c.json(data, 502);
    return c.json(data);
  } catch (e: any) {
    return c.json({ ok: false, error: e.message || '同步失败' }, 502);
  }
});

// 5. GitHub Actions release webhook endpoint to auto-sync active ECS cache & push OTA update to all online agents
relaysRouter.post('/ci-sync', async (c) => {
  const active = await getActiveRelayConfig(c.env);
  const expectedSecret = c.env.CI_SYNC_SECRET || active.relaySecret;
  const providedSecret = c.req.header('X-Sync-Secret') || '';
  if (!providedSecret || !expectedSecret || !(await timingSafeEqualStr(providedSecret, expectedSecret))) {
    return c.json({ error: 'unauthorized' }, 401);
  }
  const body = await c.req.json().catch(() => ({}));
  const tag = String(body.tag || 'latest').trim();
  const origin = new URL(c.req.url).origin;
  if (active.isFallbackDO) return c.json({ ok: true, skipped: 'emergency_do' });
  const directDLUrl = active.directHttpUrl ? `${active.directHttpUrl}/dl` : '';
  try {
    const res = await fetch(`${active.httpUrl}/internal/sync-release`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Relay-Secret': active.relaySecret },
      body: JSON.stringify({ tag, control_url: origin }),
    });
    const syncData: any = await res.json().catch(() => ({ ok: res.ok }));

    // Automatically push OTA update to all online agents after release sync!
    let pushedCount = 0;
    try {
      const pushRes = await fetch(`${active.httpUrl}/internal/push-update`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Relay-Secret': active.relaySecret },
        body: JSON.stringify({
          target_version: tag.replace(/^v/i, ''),
          control_url: origin,
          direct_dl_url: directDLUrl,
        }),
      });
      const pushData: any = await pushRes.json().catch(() => ({}));
      pushedCount = pushData.count || 0;
    } catch {}

    return c.json({ ...syncData, ota_pushed_count: pushedCount });
  } catch (e: any) {
    return c.json({ ok: false, error: e.message }, 502);
  }
});

// 6. Delete a relay node
relaysRouter.delete('/:id', requireAuth, async (c) => {
  const user = c.get('user');
  const isAdmin = user.role === 'admin';
  const id = c.req.param('id');
  const node = await c.env.DB.prepare('SELECT id, user_id FROM relay_nodes WHERE id = ?').bind(id).first<{ id: string; user_id: string }>();
  if (!node) return c.json({ error: '节点不存在' }, 404);
  if (!isAdmin && node.user_id !== user.id) {
    return c.json({ error: '无权删除该中继节点' }, 403);
  }
  await c.env.DB.prepare('DELETE FROM relay_nodes WHERE id = ?').bind(id).run();
  return c.json({ success: true });
});

// 7. User settings (EdgeNet / cf-webhook integration)
relaysRouter.get('/settings', requireAuth, async (c) => {
  const user = c.get('user');
  const row = await c.env.DB.prepare('SELECT webhook_url, webhook_events FROM user_settings WHERE user_id = ?')
    .bind(user.id)
    .first<{ webhook_url: string; webhook_events: string }>();

  let events = ['pair', 'connect', 'ssh_deploy', 'relay_switch'];
  if (row?.webhook_events) {
    try {
      events = JSON.parse(row.webhook_events);
    } catch {}
  }
  return c.json({
    webhook_url: row?.webhook_url || '',
    webhook_events: events,
  });
});

relaysRouter.put('/settings', requireAuth, async (c) => {
  const user = c.get('user');
  const body = await c.req.json().catch(() => ({}));
  const webhookUrl = String(body.webhook_url || '').trim();
  if (!isValidPublicHttpsWebhookUrl(webhookUrl)) {
    return c.json({ error: 'Webhook 地址必须为空或合法的公网 HTTPS URL（禁止内网/本地地址）' }, 400);
  }
  const events = Array.isArray(body.webhook_events) ? body.webhook_events : ['pair', 'connect', 'ssh_deploy', 'relay_switch'];

  await c.env.DB.prepare(
    `INSERT INTO user_settings (user_id, webhook_url, webhook_events, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET webhook_url = excluded.webhook_url, webhook_events = excluded.webhook_events, updated_at = excluded.updated_at`
  )
    .bind(user.id, webhookUrl, JSON.stringify(events), Date.now())
    .run();

  return c.json({ success: true });
});

relaysRouter.post('/settings/test-webhook', requireAuth, async (c) => {
  const user = c.get('user');
  await dispatchUserWebhook(c.env, user.id, 'pair', {
    test: true,
    message: '来自 cf-remote 的测试通知（与 EdgeNet Webhook 联动正常）',
    user: user.username,
  });
  return c.json({ success: true });
});
