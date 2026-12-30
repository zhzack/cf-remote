import { Hono } from 'hono';
import { Env, UserSession, DeviceRow, AlertRuleRow, AlertEventRow } from '../types';
import { requireAuth } from '../auth';
import { randomHex } from '../crypto';
import { getActiveRelayConfig } from '../relayResolver';
import { parseHardwareInfo, RelayOnlineEntry } from './devices';

export const alertsRouter = new Hono<{ Bindings: Env; Variables: { user: UserSession; token: string } }>();

const VALID_METRICS = new Set(['offline', 'cpu', 'mem', 'disk']);
const VALID_WEBHOOK_TYPES = new Set(['feishu', 'wecom', 'dingtalk', 'telegram', 'generic']);

function isPrivateOrLoopbackIPv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

export function validateWebhookUrl(rawUrl: string): { ok: boolean; url?: URL; error?: string } {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return { ok: false, error: '请填写 Webhook URL' };

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Webhook URL 格式无效' };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, error: 'Webhook URL 仅支持 https:// 或 http://' };
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) return { ok: false, error: 'Webhook 主机名为空' };

  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return { ok: false, error: '安全拦截：禁止向 localhost 或内网域名发送 Webhook' };
  }

  // Block integer / hex / octal single-token IP tricks (e.g. 2130706433, 0x7f000001)
  if (/^(0x[0-9a-f]+|\d+)$/i.test(host)) {
    return { ok: false, error: '安全拦截：禁止使用整数/十六进制 IP 地址' };
  }

  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) && isPrivateOrLoopbackIPv4(host)) {
    return { ok: false, error: '安全拦截：禁止向私网、回环或云元数据 IP 发送 Webhook' };
  }

  if (host.includes(':')) {
    if (
      host === '::' ||
      host === '::1' ||
      /^0+:0+:0+:0+:0+:0+:0+:[01]$/.test(host) ||
      host.startsWith('fe80:') ||
      host.startsWith('fc') ||
      host.startsWith('fd')
    ) {
      return { ok: false, error: '安全拦截：禁止向 IPv6 回环或私网地址发送 Webhook' };
    }
    if (host.startsWith('::ffff:')) {
      const mapped = host.slice('::ffff:'.length);
      if (isPrivateOrLoopbackIPv4(mapped)) {
        return { ok: false, error: '安全拦截：禁止向 IPv4 映射私网地址发送 Webhook' };
      }
    }
  }

  return { ok: true, url: parsed };
}

export interface AlertWebhookPayload {
  title: string;
  message: string;
  rule_name: string;
  device_id: string;
  device_name: string;
  metric: string;
  value: number;
  threshold: number;
  is_test?: boolean;
}

export async function sendFormattedAlertWebhook(
  webhookUrl: string,
  webhookType: string,
  payload: AlertWebhookPayload
): Promise<{ ok: boolean; status: number; error?: string }> {
  const check = validateWebhookUrl(webhookUrl);
  if (!check.ok || !check.url) {
    return { ok: false, status: 0, error: check.error || 'URL 校验失败' };
  }

  const type = VALID_WEBHOOK_TYPES.has(webhookType) ? webhookType : 'generic';
  const tsIso = new Date().toISOString();
  const plainText = `${payload.title}\n${payload.message}\n时间: ${tsIso}`;
  const mdText = `**${payload.title}**\n> 设备: ${payload.device_name || payload.device_id}\n> 指标: ${payload.metric}\n> 详情: ${payload.message}\n> 时间: ${tsIso}`;

  let bodyObj: Record<string, unknown>;
  switch (type) {
    case 'feishu':
      bodyObj = {
        msg_type: 'text',
        content: {
          text: plainText,
        },
      };
      break;
    case 'wecom':
      bodyObj = {
        msgtype: 'markdown',
        markdown: {
          content: mdText,
        },
      };
      break;
    case 'dingtalk':
      bodyObj = {
        msgtype: 'markdown',
        markdown: {
          title: payload.title,
          text: `### ${payload.title}\n\n- **设备**: ${payload.device_name || payload.device_id}\n- **指标**: ${payload.metric}\n- **详情**: ${payload.message}\n- **时间**: ${tsIso}`,
        },
      };
      break;
    case 'telegram': {
      const chatId = check.url.searchParams.get('chat_id') || undefined;
      bodyObj = {
        ...(chatId ? { chat_id: chatId } : {}),
        text: `<b>${payload.title}</b>\n${payload.message}\n<i>${tsIso}</i>`,
        parse_mode: 'HTML',
      };
      break;
    }
    default:
      bodyObj = {
        source: 'cf-remote',
        event: payload.is_test ? 'alert_test' : 'alert',
        title: payload.title,
        message: payload.message,
        rule_name: payload.rule_name,
        device_id: payload.device_id,
        device_name: payload.device_name,
        metric: payload.metric,
        value: payload.value,
        threshold: payload.threshold,
        timestamp: tsIso,
      };
      break;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const res = await fetch(check.url.toString(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'cf-remote-alerts/0.7',
      },
      body: JSON.stringify(bodyObj),
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return { ok: false, status: res.status, error: text.slice(0, 200) || `HTTP ${res.status}` };
    }
    return { ok: true, status: res.status };
  } catch (e: any) {
    clearTimeout(timer);
    return {
      ok: false,
      status: 0,
      error: e?.name === 'AbortError' ? 'Webhook 请求超时 (6s)' : e?.message || 'Webhook 发送失败',
    };
  }
}

async function fetchOnlineSnapshot(
  env: Env,
  origin: string,
  ownerId?: string
): Promise<{ map: Map<string, RelayOnlineEntry>; relayReachable: boolean }> {
  const active = await getActiveRelayConfig(env, origin);
  const map = new Map<string, RelayOnlineEntry>();
  let relayReachable = false;

  const qs = ownerId ? `?owner_id=${encodeURIComponent(ownerId)}` : '';

  if (!active.isFallbackDO) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4000);
      const res = await fetch(`${active.httpUrl}/internal/online${qs}`, {
        headers: { 'X-Relay-Secret': active.relaySecret },
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (res.ok) {
        relayReachable = true;
        const data = (await res.json()) as { devices?: RelayOnlineEntry[] };
        for (const d of data.devices || []) map.set(d.device_id, d);
      }
    } catch {}
  }

  try {
    const stub = env.EDGE_RELAY.get(env.EDGE_RELAY.idFromName('global'));
    const res = await stub.fetch(`https://edge-relay/internal/online${qs}`);
    if (res.ok) {
      const data = (await res.json()) as { devices?: RelayOnlineEntry[] };
      for (const d of data.devices || []) {
        if (!map.has(d.device_id)) map.set(d.device_id, { ...d, via_edge_do: true });
      }
      if (active.isFallbackDO) relayReachable = true;
    }
  } catch {}

  return { map, relayReachable };
}

/**
 * Evaluates all enabled alert rules (optionally scoped to one user), dispatches webhooks, and logs alert_events.
 */
export async function runAlertSweep(env: Env, origin: string, onlyUserId?: string) {
  const rulesRes = onlyUserId
    ? await env.DB.prepare('SELECT * FROM alert_rules WHERE enabled = 1 AND user_id = ?')
        .bind(onlyUserId)
        .all<AlertRuleRow>()
    : await env.DB.prepare('SELECT * FROM alert_rules WHERE enabled = 1').all<AlertRuleRow>();

  const rules = rulesRes.results || [];
  if (rules.length === 0) {
    return { checked_rules: 0, triggered_count: 0, events: [] as any[] };
  }

  const [{ map: onlineMap, relayReachable }, devicesRes] = await Promise.all([
    fetchOnlineSnapshot(env, origin, onlyUserId),
    onlyUserId
      ? env.DB.prepare('SELECT * FROM devices WHERE user_id = ?').bind(onlyUserId).all<DeviceRow>()
      : env.DB.prepare('SELECT * FROM devices').all<DeviceRow>(),
  ]);

  const devicesByUser = new Map<string, DeviceRow[]>();
  const deviceById = new Map<string, DeviceRow>();
  for (const dev of devicesRes.results || []) {
    deviceById.set(dev.id, dev);
    const list = devicesByUser.get(dev.user_id) || [];
    list.push(dev);
    devicesByUser.set(dev.user_id, list);
  }

  const now = Date.now();
  const events: any[] = [];

  for (const rule of rules) {
    const cooldownMs = Math.max(1, rule.cooldown_min || 15) * 60_000;
    if (rule.last_triggered_at > 0 && now - rule.last_triggered_at < cooldownMs) {
      continue;
    }

    const targets: DeviceRow[] =
      rule.device_id === '*' || !rule.device_id
        ? devicesByUser.get(rule.user_id) || []
        : (() => {
            const d = deviceById.get(rule.device_id);
            return d && d.user_id === rule.user_id ? [d] : [];
          })();

    let ruleFired = false;

    for (const dev of targets) {
      const live = onlineMap.get(dev.id);
      const hw = parseHardwareInfo(live?.sysinfo?.hardware, undefined);

      let triggered = false;
      let value = 0;
      let message = '';

      if (rule.metric === 'offline') {
        // Avoid false-positive offline floods if Relay itself was unreachable during this sweep
        if (relayReachable && !live) {
          triggered = true;
          const offlineMin = dev.last_seen_at > 0 ? Math.max(0, Math.round((now - dev.last_seen_at) / 60_000)) : 0;
          value = offlineMin;
          message = `设备 ${dev.name} 当前已离线${offlineMin > 0 ? `（约 ${offlineMin} 分钟）` : ''}`;
        }
      } else if (live && hw) {
        if (rule.metric === 'cpu') {
          value = Math.round(Number(hw.cpu_usage_pct || 0) * 10) / 10;
          if (value >= rule.threshold) {
            triggered = true;
            message = `设备 ${dev.name} CPU 使用率 ${value}% >= 阈值 ${rule.threshold}%`;
          }
        } else if (rule.metric === 'mem' && hw.mem_total_mb > 0) {
          value = Math.round(((hw.mem_used_mb / hw.mem_total_mb) * 100) * 10) / 10;
          if (value >= rule.threshold) {
            triggered = true;
            message = `设备 ${dev.name} 内存使用率 ${value}% (${hw.mem_used_mb}/${hw.mem_total_mb} MB) >= 阈值 ${rule.threshold}%`;
          }
        } else if (rule.metric === 'disk' && hw.disk_total_gb > 0) {
          value = Math.round(((hw.disk_used_gb / hw.disk_total_gb) * 100) * 10) / 10;
          if (value >= rule.threshold) {
            triggered = true;
            message = `设备 ${dev.name} 磁盘使用率 ${value}% (${hw.disk_used_gb}/${hw.disk_total_gb} GB) >= 阈值 ${rule.threshold}%`;
          }
        }
      }

      if (!triggered) continue;

      ruleFired = true;
      const whRes = await sendFormattedAlertWebhook(rule.webhook_url, rule.webhook_type, {
        title: `[CF-Remote 告警] ${rule.name}`,
        message,
        rule_name: rule.name,
        device_id: dev.id,
        device_name: dev.name,
        metric: rule.metric,
        value,
        threshold: rule.threshold,
      });

      const eventId = 'aev_' + randomHex(8);
      await env.DB.prepare(
        `INSERT INTO alert_events
         (id, rule_id, user_id, device_id, device_name, metric, value, threshold, message, webhook_ok, webhook_status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(
          eventId,
          rule.id,
          rule.user_id,
          dev.id,
          dev.name,
          rule.metric,
          value,
          rule.threshold,
          message,
          whRes.ok ? 1 : 0,
          whRes.status || 0,
          now
        )
        .run();

      events.push({
        id: eventId,
        rule_id: rule.id,
        rule_name: rule.name,
        device_id: dev.id,
        device_name: dev.name,
        metric: rule.metric,
        value,
        threshold: rule.threshold,
        message,
        webhook_ok: whRes.ok,
        webhook_status: whRes.status || 0,
        created_at: now,
      });
    }

    if (ruleFired) {
      await env.DB.prepare('UPDATE alert_rules SET last_triggered_at = ? WHERE id = ?')
        .bind(now, rule.id)
        .run();
    }
  }

  return {
    checked: rules.length,
    triggered: events.length,
    checked_rules: rules.length,
    triggered_count: events.length,
    events,
  };
}

function formatRule(row: AlertRuleRow & { device_name?: string }) {
  const cd = row.cooldown_min || 15;
  return {
    id: row.id,
    name: row.name,
    device_id: row.device_id || '*',
    device_name: row.device_id === '*' ? '全部设备' : row.device_name || '',
    metric: row.metric,
    threshold: row.threshold,
    webhook_url: row.webhook_url,
    webhook_type: row.webhook_type || 'generic',
    cooldown_min: cd,
    cooldown_minutes: cd,
    enabled: row.enabled === 1,
    last_triggered_at: row.last_triggered_at || 0,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

// 1. List alert rules
alertsRouter.get('/rules', requireAuth, async (c) => {
  const user = c.get('user');
  const res = await c.env.DB.prepare(
    `SELECT r.*, d.name as device_name
     FROM alert_rules r
     LEFT JOIN devices d ON r.device_id = d.id
     WHERE r.user_id = ?
     ORDER BY r.created_at DESC`
  )
    .bind(user.id)
    .all<AlertRuleRow & { device_name?: string }>();

  return c.json({
    ok: true,
    rules: (res.results || []).map(formatRule),
  });
});

// 2. Create alert rule
alertsRouter.post('/rules', requireAuth, async (c) => {
  const user = c.get('user');
  const body = await c.req.json().catch(() => null);
  if (!body || !body.metric || !body.webhook_url) {
    return c.json({ error: '请填写监控指标 metric 与 Webhook URL' }, 400);
  }

  const metric = String(body.metric).trim().toLowerCase();
  if (!VALID_METRICS.has(metric)) {
    return c.json({ error: '无效的监控指标，仅支持 offline / cpu / mem / disk' }, 400);
  }

  const whCheck = validateWebhookUrl(String(body.webhook_url));
  if (!whCheck.ok) return c.json({ error: whCheck.error }, 400);

  const deviceId = body.device_id && String(body.device_id).trim() !== '*' ? String(body.device_id).trim() : '*';
  let deviceName = '全部设备';
  if (deviceId !== '*') {
    const dev = await c.env.DB.prepare('SELECT id, name FROM devices WHERE id = ? AND user_id = ?')
      .bind(deviceId, user.id)
      .first<{ id: string; name: string }>();
    if (!dev) return c.json({ error: '目标设备不存在或无权操作' }, 404);
    deviceName = dev.name;
  }

  const threshold =
    metric === 'offline' ? 0 : Math.min(100, Math.max(1, Number(body.threshold ?? 85) || 85));
  const webhookType = VALID_WEBHOOK_TYPES.has(String(body.webhook_type || '').toLowerCase())
    ? String(body.webhook_type).toLowerCase()
    : 'generic';
  const rawCooldown = body.cooldown_min ?? body.cooldown_minutes ?? 15;
  const cooldownMin = Math.min(1440, Math.max(1, parseInt(String(rawCooldown), 10) || 15));
  const enabled = body.enabled !== false ? 1 : 0;
  const name = String(body.name || `${deviceName} ${metric.toUpperCase()} 告警`).trim().slice(0, 80);

  const id = 'alr_' + randomHex(6);
  const now = Date.now();
  await c.env.DB.prepare(
    `INSERT INTO alert_rules
     (id, user_id, name, device_id, metric, threshold, webhook_url, webhook_type, cooldown_min, enabled, last_triggered_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
  )
    .bind(
      id,
      user.id,
      name,
      deviceId,
      metric,
      threshold,
      String(body.webhook_url).trim(),
      webhookType,
      cooldownMin,
      enabled,
      now,
      now
    )
    .run();

  return c.json({
    ok: true,
    id,
    rule: {
      id,
      name,
      device_id: deviceId,
      device_name: deviceName,
      metric,
      threshold,
      webhook_url: String(body.webhook_url).trim(),
      webhook_type: webhookType,
      cooldown_min: cooldownMin,
      cooldown_minutes: cooldownMin,
      enabled: enabled === 1,
      last_triggered_at: 0,
      created_at: now,
      updated_at: now,
    },
  });
});

// 3. Update alert rule
alertsRouter.patch('/rules/:id', requireAuth, async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));

  const row = await c.env.DB.prepare('SELECT * FROM alert_rules WHERE id = ? AND user_id = ?')
    .bind(id, user.id)
    .first<AlertRuleRow>();
  if (!row) return c.json({ error: '告警规则不存在或无权操作' }, 404);

  const metric =
    body.metric !== undefined && VALID_METRICS.has(String(body.metric).toLowerCase())
      ? String(body.metric).toLowerCase()
      : row.metric;

  let webhookUrl = row.webhook_url;
  if (body.webhook_url !== undefined) {
    const check = validateWebhookUrl(String(body.webhook_url));
    if (!check.ok) return c.json({ error: check.error }, 400);
    webhookUrl = String(body.webhook_url).trim();
  }

  let deviceId = row.device_id;
  if (body.device_id !== undefined) {
    const nextDev = String(body.device_id).trim() || '*';
    if (nextDev !== '*') {
      const owned = await c.env.DB.prepare('SELECT id FROM devices WHERE id = ? AND user_id = ?')
        .bind(nextDev, user.id)
        .first();
      if (!owned) return c.json({ error: '目标设备不存在或无权操作' }, 404);
    }
    deviceId = nextDev;
  }

  const name = body.name !== undefined ? String(body.name).trim().slice(0, 80) || row.name : row.name;
  const threshold =
    metric === 'offline'
      ? 0
      : body.threshold !== undefined
      ? Math.min(100, Math.max(1, Number(body.threshold) || row.threshold))
      : row.threshold;
  const webhookType =
    body.webhook_type !== undefined && VALID_WEBHOOK_TYPES.has(String(body.webhook_type).toLowerCase())
      ? String(body.webhook_type).toLowerCase()
      : row.webhook_type;
  const patchCooldown = body.cooldown_min ?? body.cooldown_minutes;
  const cooldownMin =
    patchCooldown !== undefined
      ? Math.min(1440, Math.max(1, parseInt(String(patchCooldown), 10) || row.cooldown_min))
      : row.cooldown_min;
  const enabled = body.enabled !== undefined ? (body.enabled ? 1 : 0) : row.enabled;

  await c.env.DB.prepare(
    `UPDATE alert_rules
     SET name = ?, device_id = ?, metric = ?, threshold = ?, webhook_url = ?, webhook_type = ?, cooldown_min = ?, enabled = ?, updated_at = ?
     WHERE id = ? AND user_id = ?`
  )
    .bind(name, deviceId, metric, threshold, webhookUrl, webhookType, cooldownMin, enabled, Date.now(), id, user.id)
    .run();

  return c.json({ ok: true });
});

// 4. Delete alert rule
alertsRouter.delete('/rules/:id', requireAuth, async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  await c.env.DB.prepare('DELETE FROM alert_rules WHERE id = ? AND user_id = ?').bind(id, user.id).run();
  return c.json({ ok: true });
});

// 5. Recent alert events
alertsRouter.get('/events', requireAuth, async (c) => {
  const user = c.get('user');
  const res = await c.env.DB.prepare(
    `SELECT e.*, r.name as rule_name
     FROM alert_events e
     LEFT JOIN alert_rules r ON e.rule_id = r.id
     WHERE e.user_id = ?
     ORDER BY e.created_at DESC
     LIMIT 50`
  )
    .bind(user.id)
    .all<AlertEventRow & { rule_name?: string }>();

  const events = (res.results || []).map((e) => ({
    id: e.id,
    rule_id: e.rule_id,
    rule_name: e.rule_name || '',
    device_id: e.device_id,
    device_name: e.device_name,
    metric: e.metric,
    value: e.value,
    threshold: e.threshold,
    message: e.message,
    webhook_ok: e.webhook_ok === 1,
    webhook_status: e.webhook_status,
    created_at: e.created_at,
  }));

  return c.json({ ok: true, events });
});

// 6. Send test webhook alert (with SSRF protection)
alertsRouter.post('/test', requireAuth, async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || !body.webhook_url) {
    return c.json({ ok: false, error: '请提供 webhook_url' }, 400);
  }
  const webhookUrl = String(body.webhook_url).trim();
  const webhookType = String(body.webhook_type || 'generic').trim().toLowerCase();

  const check = validateWebhookUrl(webhookUrl);
  if (!check.ok) {
    return c.json({ ok: false, error: check.error }, 400);
  }

  const res = await sendFormattedAlertWebhook(webhookUrl, webhookType, {
    title: '[CF-Remote 测试告警] Webhook 连通性验证',
    message: '这是一条来自 CF-Remote 设备巡检告警中心的测试消息，Webhook 通道配置正常。',
    rule_name: 'Webhook 测试',
    device_id: 'test-device',
    device_name: '测试节点',
    metric: 'test',
    value: 0,
    threshold: 0,
    is_test: true,
  });

  if (!res.ok) {
    return c.json({ ok: false, status: res.status, error: res.error || 'Webhook 测试发送失败' }, 502);
  }
  return c.json({ ok: true, status: res.status });
});

// 7. Run alert sweep immediately for current user
alertsRouter.post('/check-now', requireAuth, async (c) => {
  const user = c.get('user');
  const origin = new URL(c.req.url).origin;
  const result = await runAlertSweep(c.env, origin, user.id);
  return c.json({ ok: true, ...result });
});
