import { Hono } from 'hono';
import { Env, UserSession, DeviceRow, ShareLinkRow } from '../types';
import { requireAuth } from '../auth';
import { buildICEServers, bytesToBase64Url, randomHex, sha256Hex, signRelayTicket } from '../crypto';
import { getActiveRelayConfig, getEmergencyDOClientWsUrl } from '../relayResolver';
import { fetchOnlineMap } from './devices';

export const sharesRouter = new Hono<{ Bindings: Env; Variables: { user: UserSession; token: string } }>();

function computeLinkStatus(row: ShareLinkRow, now: number): 'active' | 'revoked' | 'expired' | 'exhausted' {
  if (row.revoked === 1) return 'revoked';
  if (row.expires_at <= now) return 'expired';
  if (row.max_uses > 0 && row.use_count >= row.max_uses) return 'exhausted';
  return 'active';
}

async function lookupShareLinkByToken(db: D1Database, token: string) {
  const trimmed = String(token || '').trim();
  if (!trimmed || trimmed.length < 16) {
    return { ok: false as const, status: 404, error: '无效的分享链接' };
  }
  const tokenHash = await sha256Hex(trimmed);
  const row = await db
    .prepare('SELECT * FROM share_links WHERE token_hash = ? LIMIT 1')
    .bind(tokenHash)
    .first<ShareLinkRow>();

  if (!row) {
    return { ok: false as const, status: 404, error: '分享链接不存在或已失效' };
  }
  const now = Date.now();
  if (row.revoked === 1) {
    return { ok: false as const, status: 410, error: '该分享链接已被创建者撤销' };
  }
  if (row.expires_at <= now) {
    return { ok: false as const, status: 410, error: '该分享链接已过期' };
  }
  if (row.max_uses > 0 && row.use_count >= row.max_uses) {
    return { ok: false as const, status: 410, error: '该分享链接已达到最大使用次数上限' };
  }

  const device = await db
    .prepare('SELECT * FROM devices WHERE id = ? AND user_id = ? LIMIT 1')
    .bind(row.device_id, row.user_id)
    .first<DeviceRow>();
  if (!device) {
    return { ok: false as const, status: 404, error: '关联的设备已被删除' };
  }

  return { ok: true as const, link: row, device };
}

// --- Authenticated Management Endpoints ---

// 1. List user's share links
sharesRouter.get('/', requireAuth, async (c) => {
  const user = c.get('user');
  const now = Date.now();
  const res = await c.env.DB.prepare(
    `SELECT s.*, d.name as device_name, d.os as device_os, d.slug as device_slug
     FROM share_links s
     LEFT JOIN devices d ON s.device_id = d.id
     WHERE s.user_id = ?
     ORDER BY s.created_at DESC
     LIMIT 100`
  )
    .bind(user.id)
    .all<ShareLinkRow & { device_name?: string; device_os?: string; device_slug?: string }>();

  const shares = (res.results || []).map((row) => ({
    id: row.id,
    device_id: row.device_id,
    device_name: row.device_name || '已删除设备',
    device_os: row.device_os || '',
    device_slug: row.device_slug || '',
    token_prefix: row.token_prefix || '',
    permission: row.permission === 'control' ? 'control' : 'view',
    label: row.label || '',
    max_uses: row.max_uses || 0,
    use_count: row.use_count || 0,
    revoked: row.revoked === 1,
    status: computeLinkStatus(row, now),
    expires_at: row.expires_at,
    last_used_at: row.last_used_at || 0,
    created_at: row.created_at,
  }));

  return c.json({ ok: true, shares });
});

// 2. Create temporary guest share link
sharesRouter.post('/', requireAuth, async (c) => {
  const user = c.get('user');
  const origin = new URL(c.req.url).origin;
  const body = await c.req.json().catch(() => null);
  if (!body || !body.device_id) {
    return c.json({ error: '请选择要分享的设备 device_id' }, 400);
  }

  const deviceId = String(body.device_id).trim();
  const device = await c.env.DB.prepare('SELECT id, name, os FROM devices WHERE id = ? AND user_id = ?')
    .bind(deviceId, user.id)
    .first<{ id: string; name: string; os: string }>();
  if (!device) {
    return c.json({ error: '目标设备不存在或无权操作' }, 404);
  }

  const permission: 'view' | 'control' = body.permission === 'control' ? 'control' : 'view';
  const rawTtl = parseInt(String(body.ttl_minutes ?? 60), 10);
  const ttlMinutes = Math.min(1440, Math.max(5, Number.isFinite(rawTtl) ? rawTtl : 60));
  const label = String(body.label || '').trim().slice(0, 80);
  const maxUses = Math.max(0, parseInt(String(body.max_uses ?? 0), 10) || 0);

  // 24-byte cryptographically random URL-safe token (stored only as SHA-256 hash)
  const rawBytes = new Uint8Array(24);
  crypto.getRandomValues(rawBytes);
  const token = bytesToBase64Url(rawBytes);
  const tokenHash = await sha256Hex(token);
  const tokenPrefix = token.slice(0, 8);

  const id = 'shr_' + randomHex(8);
  const now = Date.now();
  const expiresAt = now + ttlMinutes * 60_000;

  await c.env.DB.prepare(
    `INSERT INTO share_links
     (id, user_id, device_id, token_hash, token_prefix, permission, label, max_uses, use_count, revoked, expires_at, last_used_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, 0, ?)`
  )
    .bind(id, user.id, device.id, tokenHash, tokenPrefix, permission, label, maxUses, expiresAt, now)
    .run();

  const clientIp = c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || '';
  try {
    await c.env.DB.prepare(
      'INSERT INTO audit_logs (id, user_id, device_id, action, mode, client_ip, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
      .bind('aud_' + randomHex(6), user.id, device.id, 'share-create', `${permission}:${ttlMinutes}m`, clientIp, now)
      .run();
  } catch {}

  const shareUrl = `${origin}/share/${token}`;

  return c.json({
    ok: true,
    id,
    token,
    share_url: shareUrl,
    expires_at: expiresAt,
    permission,
    label,
    max_uses: maxUses,
    device_id: device.id,
    device_name: device.name,
  });
});

// 3. Revoke (or delete if already revoked / ?purge=1) a share link
sharesRouter.delete('/:id', requireAuth, async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const row = await c.env.DB.prepare('SELECT id, revoked FROM share_links WHERE id = ? AND user_id = ?')
    .bind(id, user.id)
    .first<{ id: string; revoked: number }>();
  if (!row) return c.json({ error: '分享链接不存在或无权操作' }, 404);

  if (row.revoked === 1 || c.req.query('purge') === '1') {
    await c.env.DB.prepare('DELETE FROM share_links WHERE id = ? AND user_id = ?').bind(id, user.id).run();
    return c.json({ ok: true, deleted: true });
  }

  await c.env.DB.prepare('UPDATE share_links SET revoked = 1 WHERE id = ? AND user_id = ?')
    .bind(id, user.id)
    .run();
  return c.json({ ok: true, revoked: true });
});

// --- PUBLIC Unauthenticated Guest Endpoints ---

// 4. Inspect guest share link metadata & live device online status
sharesRouter.get('/public/:token', async (c) => {
  const token = c.req.param('token');
  const origin = new URL(c.req.url).origin;

  const lookup = await lookupShareLinkByToken(c.env.DB, token);
  if (!lookup.ok) {
    return c.json({ ok: false, error: lookup.error }, lookup.status as any);
  }

  const { link, device } = lookup;
  const onlineRes = await fetchOnlineMap(c.env, link.user_id, origin);
  const live = onlineRes.map.get(device.id);

  return c.json({
    ok: true,
    device_name: device.name,
    device_os: live?.sysinfo?.os || device.os || '',
    permission: link.permission === 'control' ? 'control' : 'view',
    expires_at: link.expires_at,
    online: Boolean(live),
    label: link.label || '',
  });
});

// 5. Connect as guest: increment use_count & mint short-lived WebRTC client ticket
sharesRouter.post('/public/:token/connect', async (c) => {
  const token = c.req.param('token');
  const origin = new URL(c.req.url).origin;

  const lookup = await lookupShareLinkByToken(c.env.DB, token);
  if (!lookup.ok) {
    return c.json({ ok: false, error: lookup.error }, lookup.status as any);
  }

  const { link, device } = lookup;
  const now = Date.now();

  // Atomically claim a use while verifying link is still active
  const claim = await c.env.DB.prepare(
    `UPDATE share_links
     SET use_count = use_count + 1, last_used_at = ?
     WHERE id = ? AND revoked = 0 AND expires_at > ? AND (max_uses = 0 OR use_count < max_uses)`
  )
    .bind(now, link.id, now)
    .run();

  if (!claim.meta || claim.meta.changes !== 1) {
    return c.json({ ok: false, error: '该分享链接已过期、被撤销或达到使用次数上限' }, 410);
  }

  const [active, onlineRes] = await Promise.all([
    getActiveRelayConfig(c.env, origin),
    fetchOnlineMap(c.env, link.user_id, origin),
  ]);
  const live = onlineRes.map.get(device.id);

  const permission: 'view' | 'control' = link.permission === 'control' ? 'control' : 'view';
  const mode = permission === 'view' ? 'view' : 'full';
  const guestIdentity = `guest_${link.id}`;
  const sessionId = 'gst_' + randomHex(8);

  const remainingSec = Math.max(30, Math.floor((link.expires_at - now) / 1000));
  const turnTtlSec = Math.min(24 * 3600, remainingSec);
  const iceServers = await buildICEServers(guestIdentity, active.turnHost, active.turnPort, active.turnSecret, turnTtlSec);

  const exp = Math.floor(now / 1000) + Math.min(300, remainingSec);
  const clientToken = await signRelayTicket(
    {
      kind: 'client',
      session_id: sessionId,
      device_id: device.id,
      user_id: guestIdentity,
      mode,
      ice_servers: iceServers,
      exp,
    },
    active.relaySecret
  );

  const ip = c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || '';
  try {
    await c.env.DB.prepare(
      'INSERT INTO audit_logs (id, user_id, device_id, action, mode, client_ip, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
      .bind('aud_' + randomHex(6), link.user_id, device.id, 'guest-connect', permission, ip, now)
      .run();
  } catch {}

  const useEdgeDo = Boolean(live?.via_edge_do) || active.isFallbackDO;
  const relayWsUrl = useEdgeDo ? getEmergencyDOClientWsUrl(origin) : active.wsUrl;

  let screens = [];
  try {
    screens = JSON.parse(device.screens_json || '[]');
  } catch {}
  if (live?.sysinfo?.screens?.length) {
    screens = live.sysinfo.screens;
  }

  return c.json({
    session_id: sessionId,
    relay_ws_url: relayWsUrl,
    via_edge_do: useEdgeDo,
    token: clientToken,
    ice_servers: iceServers,
    mode,
    permission,
    expires_at: link.expires_at,
    label: link.label || '',
    device: {
      id: device.id,
      name: device.name,
      slug: device.slug || '',
      os: live?.sysinfo?.os || device.os,
      arch: live?.sysinfo?.arch || device.arch,
      hostname: live?.sysinfo?.hostname || device.hostname,
      ssh_port: device.ssh_port || 22,
      has_display: live?.sysinfo?.has_display !== undefined ? live.sysinfo.has_display : device.has_display === 1,
      screens,
    },
  });
});
