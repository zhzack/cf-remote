import { Hono } from 'hono';
import { Env, UserSession, DeviceRow, ClipboardSettingsRow, ClipboardHistoryRow } from '../types';
import { requireAuth } from '../auth';
import { randomHex, sha256Hex } from '../crypto';
import { getActiveRelayConfig } from '../relayResolver';
import { callAgentRPC } from '../relayRpc';
import { fetchOnlineMap, parseHardwareInfo } from './devices';

export const fleetRouter = new Hono<{ Bindings: Env; Variables: { user: UserSession; token: string } }>();

const VALID_POWER_ACTIONS = new Set(['lock', 'sleep', 'reboot', 'shutdown']);

function parseJsonArray<T>(raw: string | null | undefined): T[] {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function normalizeMac(raw: string): string {
  const clean = String(raw || '').trim().toUpperCase().replace(/-/g, ':');
  if (/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(clean)) {
    return clean;
  }
  return '';
}

function subnet24(ip: string): string {
  const m = /^(\d+\.\d+\.\d+)\.\d+$/.exec((ip || '').trim());
  return m ? m[1] : '';
}

// 1. Get clipboard sync settings + merged Relay/D1 history
fleetRouter.get('/clipboard', requireAuth, async (c) => {
  const user = c.get('user');
  const origin = new URL(c.req.url).origin;
  const active = await getActiveRelayConfig(c.env, origin);

  const [settingsRow, histRes, relayHist] = await Promise.all([
    c.env.DB.prepare('SELECT * FROM clipboard_settings WHERE user_id = ?')
      .bind(user.id)
      .first<ClipboardSettingsRow>(),
    c.env.DB.prepare(
      'SELECT * FROM clipboard_history WHERE user_id = ? ORDER BY created_at DESC LIMIT 30'
    )
      .bind(user.id)
      .all<ClipboardHistoryRow>(),
    active.isFallbackDO
      ? Promise.resolve([] as any[])
      : (async () => {
          try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 2500);
            const res = await fetch(
              `${active.httpUrl}/internal/clipboard/history?owner_id=${encodeURIComponent(user.id)}`,
              {
                headers: { 'X-Relay-Secret': active.relaySecret },
                signal: controller.signal,
              }
            );
            clearTimeout(timer);
            if (!res.ok) return [];
            const data: any = await res.json().catch(() => ({}));
            return Array.isArray(data?.history) ? data.history : Array.isArray(data?.items) ? data.items : [];
          } catch {
            return [];
          }
        })(),
  ]);

  const settings = {
    enabled: settingsRow ? settingsRow.enabled === 1 : false,
    device_ids: settingsRow ? parseJsonArray<string>(settingsRow.device_ids_json) : [],
    updated_at: settingsRow?.updated_at || 0,
  };

  // Merge D1 history and live Relay history, deduplicating by (text_hash + 5s bucket) or id
  const merged: Array<{
    id: string;
    source_device_id: string;
    source_device_name: string;
    text: string;
    hash: string;
    created_at: number;
  }> = [];
  const seenKeys = new Set<string>();

  for (const r of histRes.results || []) {
    const key = `${r.text_hash}:${Math.floor((r.created_at || 0) / 5000)}`;
    seenKeys.add(key);
    merged.push({
      id: r.id,
      source_device_id: r.source_device_id || '',
      source_device_name: r.source_device_name || '',
      text: r.text_content,
      hash: r.text_hash,
      created_at: r.created_at,
    });
  }

  for (const item of relayHist) {
    const text = String(item?.text ?? item?.text_content ?? '');
    if (!text) continue;
    const hash = String(item?.hash ?? item?.text_hash ?? (await sha256Hex(text)));
    const ts = Number(item?.created_at ?? item?.ts ?? Date.now());
    const key = `${hash}:${Math.floor(ts / 5000)}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    merged.push({
      id: String(item?.id || `rel_${hash.slice(0, 10)}`),
      source_device_id: String(item?.source_device_id || ''),
      source_device_name: String(item?.source_device_name || ''),
      text,
      hash,
      created_at: ts,
    });
  }

  merged.sort((a, b) => b.created_at - a.created_at);

  return c.json({
    ok: true,
    enabled: settings.enabled,
    device_ids: settings.device_ids,
    settings,
    history: merged.slice(0, 30),
  });
});

// 2. Update clipboard sync settings and push config to active Relay
fleetRouter.put('/clipboard/settings', requireAuth, async (c) => {
  const user = c.get('user');
  const origin = new URL(c.req.url).origin;
  const body = await c.req.json().catch(() => null);
  if (!body) return c.json({ error: '请求体无效' }, 400);

  const enabled = Boolean(body.enabled);
  const rawIds: string[] = Array.isArray(body.device_ids)
    ? Array.from(new Set(body.device_ids.map((s: any) => String(s).trim()).filter(Boolean)))
    : [];

  // Filter to only devices owned by this user
  const ownedRes = await c.env.DB.prepare('SELECT id FROM devices WHERE user_id = ?')
    .bind(user.id)
    .all<{ id: string }>();
  const ownedSet = new Set((ownedRes.results || []).map((r) => r.id));
  const deviceIds = rawIds.filter((id) => ownedSet.has(id));

  const now = Date.now();
  await c.env.DB.prepare(
    `INSERT INTO clipboard_settings (user_id, enabled, device_ids_json, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       enabled = excluded.enabled,
       device_ids_json = excluded.device_ids_json,
       updated_at = excluded.updated_at`
  )
    .bind(user.id, enabled ? 1 : 0, JSON.stringify(deviceIds), now)
    .run();

  const active = await getActiveRelayConfig(c.env, origin);
  let relaySynced = false;
  let relayError = '';
  if (!active.isFallbackDO) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      const res = await fetch(`${active.httpUrl}/internal/clipboard/config`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Relay-Secret': active.relaySecret,
        },
        body: JSON.stringify({
          owner_id: user.id,
          enabled,
          device_ids: deviceIds,
        }),
        signal: controller.signal,
      });
      clearTimeout(timer);
      relaySynced = res.ok;
      if (!res.ok) {
        const d: any = await res.json().catch(() => ({}));
        relayError = String(d?.error || `Relay 返回 ${res.status}`);
      }
    } catch (e: any) {
      relayError = e?.message || '同步到 Relay 失败';
    }
  }

  return c.json({
    ok: true,
    settings: {
      enabled,
      device_ids: deviceIds,
      updated_at: now,
    },
    relay_synced: relaySynced,
    relay_error: relayError || undefined,
  });
});

// 3. Push text to clipboard across selected devices (persists in D1 + pushes to Relay)
fleetRouter.post('/clipboard/push', requireAuth, async (c) => {
  const user = c.get('user');
  const origin = new URL(c.req.url).origin;
  const body = await c.req.json().catch(() => null);
  const text = body && typeof body.text === 'string' ? body.text : '';
  if (!text) return c.json({ error: '请提供要推送的文本内容 text' }, 400);
  if (text.length > 262_144) return c.json({ error: '剪贴板文本过大（上限 256KB）' }, 400);

  const ownedRes = await c.env.DB.prepare('SELECT id, name FROM devices WHERE user_id = ?')
    .bind(user.id)
    .all<{ id: string; name: string }>();
  const ownedMap = new Map<string, string>();
  for (const r of ownedRes.results || []) ownedMap.set(r.id, r.name);

  let targetDeviceIds: string[] = [];
  if (Array.isArray(body.device_ids) && body.device_ids.length > 0) {
    targetDeviceIds = Array.from(
      new Set<string>(body.device_ids.map((s: any) => String(s).trim()).filter((id: string) => ownedMap.has(id)))
    );
  } else {
    const settingsRow = await c.env.DB.prepare('SELECT device_ids_json FROM clipboard_settings WHERE user_id = ?')
      .bind(user.id)
      .first<{ device_ids_json: string }>();
    const saved = parseJsonArray<string>(settingsRow?.device_ids_json).filter((id) => ownedMap.has(id));
    targetDeviceIds = saved.length > 0 ? saved : Array.from(ownedMap.keys());
  }

  const textHash = await sha256Hex(text);
  const id = 'clip_' + randomHex(8);
  const now = Date.now();
  const srcDeviceId = body.source_device_id ? String(body.source_device_id).trim() : 'web';
  const srcDeviceName =
    body.source_device_name
      ? String(body.source_device_name).trim()
      : ownedMap.get(srcDeviceId) || 'Web 控制台';

  await c.env.DB.prepare(
    `INSERT INTO clipboard_history (id, user_id, source_device_id, source_device_name, text_content, text_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(id, user.id, srcDeviceId, srcDeviceName, text, textHash, now)
    .run();

  // Prune history older than latest 100 items for this user
  c.executionCtx.waitUntil(
    c.env.DB.prepare(
      `DELETE FROM clipboard_history
       WHERE user_id = ? AND id NOT IN (
         SELECT id FROM clipboard_history WHERE user_id = ? ORDER BY created_at DESC LIMIT 100
       )`
    )
      .bind(user.id, user.id)
      .run()
      .catch(() => {})
  );

  const active = await getActiveRelayConfig(c.env, origin);
  let relayOk = false;
  let pushedCount = 0;
  let relayError = '';
  if (!active.isFallbackDO) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      const res = await fetch(`${active.httpUrl}/internal/clipboard/push`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Relay-Secret': active.relaySecret,
        },
        body: JSON.stringify({
          owner_id: user.id,
          text,
          hash: textHash,
          device_ids: targetDeviceIds,
          from_name: srcDeviceName,
          source_device_id: srcDeviceId,
          source_device_name: srcDeviceName,
        }),
        signal: controller.signal,
      });
      clearTimeout(timer);
      const data: any = await res.json().catch(() => ({}));
      relayOk = res.ok && data?.ok !== false;
      pushedCount = Number(data?.pushed_count ?? data?.count ?? (Array.isArray(data?.pushed) ? data.pushed.length : 0));
      if (!relayOk) {
        relayError = String(data?.error || `Relay 推送失败 (${res.status})`);
      }
    } catch (e: any) {
      relayError = e?.message || '连接 Relay 推送剪贴板失败';
    }
  } else {
    relayError = '当前处于无 ECS 应急模式，剪贴板仅保存到历史记录';
  }

  return c.json({
    ok: true,
    id,
    hash: textHash,
    device_ids: targetDeviceIds,
    relay_ok: relayOk,
    pushed_count: pushedCount,
    relay_error: relayError || undefined,
    created_at: now,
  });
});

// 4. Wake-on-LAN via auto-selected or specified online LAN helper device
fleetRouter.post('/wol/:deviceId', requireAuth, async (c) => {
  const user = c.get('user');
  const deviceId = c.req.param('deviceId');
  const origin = new URL(c.req.url).origin;
  const body = await c.req.json().catch(() => ({}));

  const [allDevRes, onlineRes] = await Promise.all([
    c.env.DB.prepare('SELECT * FROM devices WHERE user_id = ?').bind(user.id).all<DeviceRow>(),
    fetchOnlineMap(c.env, user.id, origin),
  ]);
  const allDevices = allDevRes.results || [];
  const target = allDevices.find((d) => d.id === deviceId);
  if (!target) return c.json({ error: '目标设备不存在或无权操作' }, 404);

  let mac = body?.mac ? normalizeMac(String(body.mac)) : '';
  if (body?.mac && !mac) {
    return c.json({ error: 'MAC 地址格式无效（示例：AA:BB:CC:DD:EE:FF）' }, 400);
  }
  if (!mac) {
    const savedMacs = parseJsonArray<string>(target.mac_addresses_json);
    for (const candidate of savedMacs) {
      const norm = normalizeMac(candidate);
      if (norm && norm !== '00:00:00:00:00:00') {
        mac = norm;
        break;
      }
    }
  }
  if (!mac) {
    return c.json({ error: '未记录目标设备的网卡 MAC 地址，请手动填写 mac 或等待设备上线一次自动上报' }, 400);
  }

  let helper: DeviceRow | undefined;
  if (body?.helper_device_id) {
    const helperId = String(body.helper_device_id).trim();
    helper = allDevices.find((d) => d.id === helperId);
    if (!helper) return c.json({ error: '指定的唤醒跳板设备不存在或无权操作' }, 404);
    if (!onlineRes.map.has(helper.id)) {
      return c.json({ error: `指定的唤醒跳板设备 (${helper.name}) 当前不在线` }, 400);
    }
  } else {
    // Auto-select best online helper device owned by user (prefer same /24 subnet or same public_ip)
    const targetSubnets = new Set<string>();
    for (const ip of parseJsonArray<string>(target.lan_ips_json)) {
      const sub = subnet24(ip);
      if (sub) targetSubnets.add(sub);
    }
    if (target.ip_local) {
      const sub = subnet24(target.ip_local);
      if (sub) targetSubnets.add(sub);
    }
    const targetPub = (target.public_ip || '').trim().toLowerCase();

    const candidates = allDevices
      .filter((d) => d.id !== target.id && onlineRes.map.has(d.id))
      .map((d) => {
        const live = onlineRes.map.get(d.id)!;
        let score = 0;
        const helperIps = [
          ...(live.sysinfo?.lan_ips || []),
          ...parseJsonArray<string>(d.lan_ips_json),
          live.sysinfo?.ip_local || d.ip_local || '',
        ];
        if (helperIps.some((ip) => targetSubnets.has(subnet24(ip)))) {
          score += 100;
        }
        const helperPub = (live.remote_addr || d.public_ip || '').trim().toLowerCase();
        if (targetPub && helperPub && targetPub === helperPub) {
          score += 50;
        }
        if (!live.via_edge_do) {
          score += 10;
        }
        return { device: d, score };
      })
      .sort((a, b) => b.score - a.score);

    helper = candidates[0]?.device;
  }

  if (!helper) {
    return c.json({ error: '没有可用的在线局域网辅助设备来代发魔术包，请保持至少一台同局域网设备在线' }, 400);
  }

  const rpc = await callAgentRPC(
    c.env,
    origin,
    helper.id,
    'wol_send',
    {
      mac,
      broadcast: typeof body?.broadcast === 'string' && body.broadcast.trim() ? body.broadcast.trim() : '255.255.255.255',
      target_device_id: target.id,
    },
    15,
    user.id
  );

  const clientIp = c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || '';
  try {
    await c.env.DB.prepare(
      'INSERT INTO audit_logs (id, user_id, device_id, action, mode, client_ip, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
      .bind('aud_' + randomHex(6), user.id, target.id, 'wol', `helper:${helper.id}`, clientIp, Date.now())
      .run();
  } catch {}

  if (!rpc.ok) {
    return c.json(
      {
        ok: false,
        error: rpc.error || '发送 WoL 魔术包失败',
        helper_device_id: helper.id,
        helper_device_name: helper.name,
        mac,
      },
      (rpc.status >= 400 ? rpc.status : 502) as any
    );
  }

  return c.json({
    ok: true,
    target_device_id: target.id,
    target_device_name: target.name,
    helper_device_id: helper.id,
    helper_device_name: helper.name,
    mac,
    result: rpc.data,
  });
});

// 5. Remote power management (lock / sleep / reboot / shutdown)
fleetRouter.post('/power/:deviceId', requireAuth, async (c) => {
  const user = c.get('user');
  const deviceId = c.req.param('deviceId');
  const origin = new URL(c.req.url).origin;
  const body = await c.req.json().catch(() => null);

  const action = body && typeof body.action === 'string' ? body.action.trim().toLowerCase() : '';
  if (!VALID_POWER_ACTIONS.has(action)) {
    return c.json({ error: '无效的电源操作，仅支持 lock / sleep / reboot / shutdown' }, 400);
  }
  if (body?.confirm !== true) {
    return c.json({ error: '电源控制为高危操作，需要显式传入 confirm: true' }, 400);
  }

  const row = await c.env.DB.prepare('SELECT id, name FROM devices WHERE id = ? AND user_id = ?')
    .bind(deviceId, user.id)
    .first<{ id: string; name: string }>();
  if (!row) return c.json({ error: '设备不存在或无权操作' }, 404);

  const rpc = await callAgentRPC(c.env, origin, row.id, 'power_action', { action }, 15, user.id);

  const clientIp = c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || '';
  try {
    await c.env.DB.prepare(
      'INSERT INTO audit_logs (id, user_id, device_id, action, mode, client_ip, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
      .bind('aud_' + randomHex(6), user.id, row.id, 'power', action, clientIp, Date.now())
      .run();
  } catch {}

  if (!rpc.ok) {
    return c.json(
      { ok: false, device_id: row.id, action, error: rpc.error || '电源指令执行失败' },
      (rpc.status >= 400 ? rpc.status : 502) as any
    );
  }

  return c.json({
    ok: true,
    device_id: row.id,
    device_name: row.name,
    action,
    result: rpc.data,
  });
});

// 6. Monitor Wall thumbnail snapshot (8s RPC timeout)
fleetRouter.get('/snapshot/:deviceId', requireAuth, async (c) => {
  const user = c.get('user');
  const deviceId = c.req.param('deviceId');
  const origin = new URL(c.req.url).origin;

  const row = await c.env.DB.prepare('SELECT * FROM devices WHERE id = ? AND user_id = ?')
    .bind(deviceId, user.id)
    .first<DeviceRow>();
  if (!row) return c.json({ error: '设备不存在或无权操作' }, 404);

  const maxWidth = Math.min(640, Math.max(160, parseInt(c.req.query('width') || '480', 10) || 480));
  const quality = Math.min(95, Math.max(20, parseInt(c.req.query('quality') || '55', 10) || 55));
  const force = c.req.query('force') === '1' || c.req.query('force') === 'true';

  const [rpc, onlineRes] = await Promise.all([
    callAgentRPC(c.env, origin, row.id, 'snapshot', { width: maxWidth, max_width: maxWidth, quality, force }, 8, user.id),
    fetchOnlineMap(c.env, user.id, origin),
  ]);

  const live = onlineRes.map.get(row.id);
  const fallbackHardware = parseHardwareInfo(live?.sysinfo?.hardware, row.hardware_json);

  if (!rpc.ok) {
    return c.json(
      {
        ok: false,
        device_id: row.id,
        has_display: live?.sysinfo?.has_display !== undefined ? live.sysinfo.has_display : row.has_display === 1,
        width: 0,
        height: 0,
        jpeg_b64: '',
        hardware: fallbackHardware,
        ts: Date.now(),
        error: rpc.error || '获取屏幕快照失败',
      },
      (rpc.status === 504 ? 504 : 502) as any
    );
  }

  const d: any = rpc.data || {};
  return c.json({
    ok: d.ok !== false,
    device_id: row.id,
    has_display: d.has_display !== undefined ? Boolean(d.has_display) : Boolean(d.jpeg_b64),
    width: Number(d.width || 0),
    height: Number(d.height || 0),
    jpeg_b64: String(d.jpeg_b64 || ''),
    hardware: d.hardware || fallbackHardware,
    cached: Boolean(d.cached),
    skipped_busy: Boolean(d.skipped_busy),
    prefer_live_stream: Boolean(d.prefer_live_stream),
    busy_reason: d.busy_reason ? String(d.busy_reason) : undefined,
    method: d.method ? String(d.method) : undefined,
    ts: Number(d.ts || Date.now()),
    error: d.error ? String(d.error) : undefined,
  });
});
