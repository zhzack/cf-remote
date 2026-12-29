import { Hono } from 'hono';
import { Env, UserSession, DevicePortForwardRow } from '../types';
import { requireAuth } from '../auth';
import { randomHex } from '../crypto';
import { getActiveRelayConfig } from '../relayResolver';

export const forwardsRouter = new Hono<{ Bindings: Env; Variables: { user: UserSession; token: string } }>();

async function syncForwardsToActiveRelay(env: Env, origin: string) {
  const active = await getActiveRelayConfig(env, origin);
  if (active.isFallbackDO) {
    return { ok: false, statuses: [], error: '当前处于无 ECS 应急模式，暂无法绑定公网端口' };
  }
  const res = await env.DB.prepare('SELECT * FROM device_port_forwards WHERE enabled = 1 ORDER BY created_at ASC').all<DevicePortForwardRow>();
  const rules = (res.results || []).map((r) => ({
    id: r.id,
    device_id: r.device_id,
    name: r.name,
    local_host: r.local_host || '127.0.0.1',
    local_port: r.local_port,
    remote_port: r.remote_port,
    enabled: r.enabled === 1,
  }));

  try {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 5000);
    const resp = await fetch(`${active.httpUrl}/internal/port-forwards/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Relay-Secret': active.relaySecret,
      },
      body: JSON.stringify({ rules }),
      signal: controller.signal,
    });
    clearTimeout(t);
    if (!resp.ok) {
      return { ok: false, statuses: [], error: `ECS 同步失败 (${resp.status})` };
    }
    const data: any = await resp.json().catch(() => ({}));
    return { ok: true, statuses: data.statuses || [] };
  } catch (e: any) {
    return { ok: false, statuses: [], error: e.message || '连接 ECS 失败' };
  }
}

forwardsRouter.get('/', requireAuth, async (c) => {
  const user = c.get('user');
  const origin = new URL(c.req.url).origin;
  const active = await getActiveRelayConfig(c.env, origin);

  const [dbRes, statusRes, frpsRes] = await Promise.all([
    c.env.DB.prepare(
      `SELECT f.*, d.name as device_name, d.slug as device_slug, d.os as device_os
       FROM device_port_forwards f
       LEFT JOIN devices d ON f.device_id = d.id
       WHERE f.user_id = ?
       ORDER BY f.created_at DESC`
    )
      .bind(user.id)
      .all<DevicePortForwardRow & { device_name?: string; device_slug?: string; device_os?: string }>(),
    active.isFallbackDO
      ? Promise.resolve({ statuses: [] as any[] })
      : fetch(`${active.httpUrl}/internal/port-forwards/status`, {
          headers: { 'X-Relay-Secret': active.relaySecret },
        })
          .then((r) => (r.ok ? r.json() : { statuses: [] }))
          .catch(() => ({ statuses: [] })),
    active.isFallbackDO
      ? Promise.resolve({ enabled: false, embedded: true, bind_port: 0, proxies: [] })
      : fetch(`${active.httpUrl}/internal/frps/status`, {
          headers: { 'X-Relay-Secret': active.relaySecret },
        })
          .then((r) => (r.ok ? r.json() : { enabled: false, embedded: true, bind_port: 7000, proxies: [] }))
          .catch(() => ({ enabled: false, embedded: true, bind_port: 7000, proxies: [] })),
  ]);

  const stMap = new Map<string, any>();
  for (const s of (statusRes as any)?.statuses || []) stMap.set(s.id, s);

  const forwards = (dbRes.results || []).map((r) => {
    const live = stMap.get(r.id);
    return {
      ...r,
      enabled: r.enabled === 1,
      public_host: active.turnHost || '',
      public_endpoint: active.turnHost ? `${active.turnHost}:${r.remote_port}` : `:${r.remote_port}`,
      listening: Boolean(live?.listening),
      active_conns: live?.active_conns || 0,
      listen_error: live?.error || '',
    };
  });

  const frpsStatus: any = frpsRes || { enabled: false, embedded: true, bind_port: 7000, proxies: [] };

  return c.json({
    forwards,
    ecs_public_ip: active.turnHost || '',
    direct_ws_url: active.directWsUrl || '',
    frps_port: frpsStatus.bind_port || 7000,
    frps_status: frpsStatus,
  });
});

forwardsRouter.post('/', requireAuth, async (c) => {
  const user = c.get('user');
  const body = await c.req.json().catch(() => null);
  if (!body || !body.device_id || !body.local_port || !body.remote_port) {
    return c.json({ error: '请填写目标设备、本地端口与公网暴露端口' }, 400);
  }
  const localPort = Math.min(65535, Math.max(1, parseInt(String(body.local_port), 10) || 0));
  const remotePort = Math.min(65535, Math.max(1024, parseInt(String(body.remote_port), 10) || 0));
  const localHost = String(body.local_host || '127.0.0.1').trim() || '127.0.0.1';
  const name = String(body.name || `端口 ${remotePort}→${localPort}`).trim();
  const remark = String(body.remark || '').trim();

  const conflict = await c.env.DB.prepare('SELECT id FROM device_port_forwards WHERE remote_port = ?')
    .bind(remotePort)
    .first();
  if (conflict) {
    return c.json({ error: `公网端口 ${remotePort} 已被其他穿透规则占用` }, 409);
  }

  const id = 'pf_' + randomHex(6);
  const now = Date.now();
  await c.env.DB.prepare(
    `INSERT INTO device_port_forwards
      (id, user_id, device_id, name, local_host, local_port, remote_port, enabled, remark, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
  )
    .bind(id, user.id, String(body.device_id), name, localHost, localPort, remotePort, remark, now, now)
    .run();

  const sync = await syncForwardsToActiveRelay(c.env, new URL(c.req.url).origin);
  return c.json({ id, ok: true, sync });
});

forwardsRouter.patch('/:id', requireAuth, async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const row = await c.env.DB.prepare('SELECT * FROM device_port_forwards WHERE id = ? AND user_id = ?')
    .bind(id, user.id)
    .first<DevicePortForwardRow>();
  if (!row) return c.json({ error: '规则不存在' }, 404);

  const enabled = body.enabled !== undefined ? (body.enabled ? 1 : 0) : row.enabled;
  const name = body.name !== undefined ? String(body.name).trim() || row.name : row.name;
  const localHost = body.local_host !== undefined ? String(body.local_host).trim() || '127.0.0.1' : row.local_host;
  const localPort = body.local_port !== undefined ? parseInt(String(body.local_port), 10) || row.local_port : row.local_port;
  const remotePort = body.remote_port !== undefined ? parseInt(String(body.remote_port), 10) || row.remote_port : row.remote_port;

  await c.env.DB.prepare(
    `UPDATE device_port_forwards
     SET name = ?, local_host = ?, local_port = ?, remote_port = ?, enabled = ?, updated_at = ?
     WHERE id = ? AND user_id = ?`
  )
    .bind(name, localHost, localPort, remotePort, enabled, Date.now(), id, user.id)
    .run();

  const sync = await syncForwardsToActiveRelay(c.env, new URL(c.req.url).origin);
  return c.json({ ok: true, sync });
});

forwardsRouter.delete('/:id', requireAuth, async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  await c.env.DB.prepare('DELETE FROM device_port_forwards WHERE id = ? AND user_id = ?').bind(id, user.id).run();
  const sync = await syncForwardsToActiveRelay(c.env, new URL(c.req.url).origin);
  return c.json({ ok: true, sync });
});

forwardsRouter.post('/sync', requireAuth, async (c) => {
  const sync = await syncForwardsToActiveRelay(c.env, new URL(c.req.url).origin);
  return c.json(sync);
});
