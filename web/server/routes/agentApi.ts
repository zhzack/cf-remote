import { Hono, Context, Next } from 'hono';
import { verify } from 'hono/jwt';
import { Env, DeviceRow, ApiTokenRow } from '../types';
import { checkJwtAccess, extractCandidateTokens, resolveJwtSecret } from '../auth';
import { decryptVaultJson, randomHex, sha256Hex } from '../crypto';
import { getActiveRelayConfig } from '../relayResolver';
import { fetchOnlineMap, parseHardwareInfo } from './devices';

export interface AgentApiAuth {
  userId: string;
  scopes: string[];
  authType: 'pat' | 'jwt';
  tokenId?: string;
}

type AgentApiEnv = {
  Bindings: Env;
  Variables: {
    agentAuth: AgentApiAuth;
  };
};

const FULL_SCOPES = ['devices:read', 'devices:exec', 'creds:read'];

export const agentApiRouter = new Hono<AgentApiEnv>();

// Dual auth middleware: Personal Access Token (`cfr_pat_...`) OR standard SSO JWT
agentApiRouter.use('*', async (c, next) => {
  const authHeader = c.req.header('Authorization') || '';
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

  // 1. Personal Access Token (PAT)
  if (bearerToken.startsWith('cfr_pat_')) {
    const tokenHash = await sha256Hex(bearerToken);
    const row = await c.env.DB.prepare(
      'SELECT id, user_id, scopes, expires_at FROM api_tokens WHERE token_hash = ?'
    )
      .bind(tokenHash)
      .first<Pick<ApiTokenRow, 'id' | 'user_id' | 'scopes' | 'expires_at'>>();

    if (!row) {
      return c.json({ ok: false, error: 'API Token 无效或已被吊销' }, 401);
    }

    const now = Date.now();
    if (row.expires_at > 0 && row.expires_at <= now) {
      return c.json({ ok: false, error: 'API Token 已过期，请重新生成' }, 401);
    }

    const scopes = String(row.scopes || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    c.executionCtx.waitUntil(
      c.env.DB.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?')
        .bind(now, row.id)
        .run()
        .catch(() => {})
    );

    c.set('agentAuth', {
      userId: row.user_id,
      scopes,
      authType: 'pat',
      tokenId: row.id,
    });
    await next();
    return;
  }

  // 2. Standard SSO JWT Bearer (or cookie fallback)
  const jwtSecret = resolveJwtSecret(c);
  if (!jwtSecret) {
    return c.json({ ok: false, error: '服务端未配置 JWT_SECRET，已拒绝鉴权' }, 500);
  }

  const candidates = extractCandidateTokens(c);
  if (candidates.length === 0) {
    return c.json({ ok: false, error: '未鉴权：请提供 Authorization: Bearer cfr_pat_... 或 SSO JWT' }, 401);
  }

  let validPayload: any = null;
  for (const tk of candidates) {
    if (tk.startsWith('cfr_pat_')) continue;
    try {
      const payload = await verify(tk, jwtSecret, 'HS256');
      if (payload && payload.sub) {
        validPayload = payload;
        break;
      }
    } catch {}
  }

  if (!validPayload) {
    return c.json({ ok: false, error: '登录凭证或 API Token 无效' }, 401);
  }

  const access = checkJwtAccess(validPayload);
  if (!access.ok) {
    return c.json({ ok: false, error: access.error }, 403);
  }

  c.set('agentAuth', {
    userId: String(validPayload.sub),
    scopes: FULL_SCOPES,
    authType: 'jwt',
  });
  await next();
});

function requireScope(scope: string) {
  return async (c: Context<AgentApiEnv>, next: Next) => {
    const auth = c.get('agentAuth');
    if (!auth || !auth.scopes.includes(scope)) {
      return c.json({ ok: false, error: `权限不足：当前 Token 缺少 ${scope} 权限` }, 403);
    }
    await next();
  };
}

async function resolveUserDevice(
  db: D1Database,
  userId: string,
  identifier: string,
  rootDomain: string
): Promise<DeviceRow | null> {
  let raw = identifier || '';
  try {
    raw = decodeURIComponent(raw);
  } catch {}
  raw = raw.trim();
  if (!raw) return null;

  const lower = raw.toLowerCase();
  let normalizedSlug = lower;
  const suffix = '.' + rootDomain.toLowerCase();
  if (normalizedSlug.endsWith(suffix)) {
    normalizedSlug = normalizedSlug.slice(0, -suffix.length);
  }
  normalizedSlug = normalizedSlug.replace(/^r-/, '');

  const byId = await db
    .prepare('SELECT * FROM devices WHERE user_id = ? AND id = ? LIMIT 1')
    .bind(userId, raw)
    .first<DeviceRow>();
  if (byId) return byId;

  const bySlug = await db
    .prepare('SELECT * FROM devices WHERE user_id = ? AND LOWER(slug) = ? LIMIT 1')
    .bind(userId, normalizedSlug)
    .first<DeviceRow>();
  if (bySlug) return bySlug;

  const byName = await db
    .prepare('SELECT * FROM devices WHERE user_id = ? AND LOWER(name) = ? LIMIT 1')
    .bind(userId, lower)
    .first<DeviceRow>();
  if (byName) return byName;

  return null;
}

function parseJsonArray<T>(raw: string | null | undefined): T[] {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// 1. List all user devices with live online status & hardware metrics
agentApiRouter.get('/devices', requireScope('devices:read'), async (c) => {
  const auth = c.get('agentAuth');
  const origin = new URL(c.req.url).origin;
  const rootDomain = c.env.ROOT_DOMAIN || 'b1uegrey.xyz';

  const [dbRes, onlineRes] = await Promise.all([
    c.env.DB.prepare('SELECT * FROM devices WHERE user_id = ? ORDER BY updated_at DESC')
      .bind(auth.userId)
      .all<DeviceRow>(),
    fetchOnlineMap(c.env, auth.userId, origin),
  ]);

  const devices = (dbRes.results || []).map((row) => {
    const live = onlineRes.map.get(row.id);
    const lanIps = live?.sysinfo?.lan_ips?.length
      ? live.sysinfo.lan_ips
      : parseJsonArray<string>(row.lan_ips_json);
    const hardware = parseHardwareInfo(live?.sysinfo?.hardware, row.hardware_json);
    const slug = row.slug || '';

    return {
      id: row.id,
      name: row.name,
      slug,
      domain: slug ? `r-${slug}.${rootDomain}` : '',
      os: live?.sysinfo?.os || row.os,
      arch: live?.sysinfo?.arch || row.arch,
      hostname: live?.sysinfo?.hostname || row.hostname,
      ip_local: live?.sysinfo?.ip_local || row.ip_local || '',
      lan_ips: lanIps,
      ssh_port: live?.sysinfo?.ssh_port || row.ssh_port || 22,
      has_display: live?.sysinfo?.has_display !== undefined ? live.sysinfo.has_display : row.has_display === 1,
      has_rdp: live?.sysinfo?.has_rdp !== undefined ? live.sysinfo.has_rdp : row.has_rdp === 1,
      has_vnc: live?.sysinfo?.has_vnc !== undefined ? live.sysinfo.has_vnc : row.has_vnc === 1,
      has_ffmpeg: live?.sysinfo?.has_ffmpeg !== undefined ? live.sysinfo.has_ffmpeg : row.has_ffmpeg === 1,
      agent_version: live?.sysinfo?.agent_version || row.agent_version,
      online: Boolean(live),
      via_edge_do: Boolean(live?.via_edge_do),
      hardware,
      last_seen_at: live?.last_seen || row.last_seen_at,
    };
  });

  devices.sort((a, b) => Number(b.online) - Number(a.online) || (b.last_seen_at || 0) - (a.last_seen_at || 0));

  return c.json({
    ok: true,
    devices,
    relay_ok: onlineRes.relayOk,
    active_relay_name: onlineRes.activeRelayName,
  });
});

// 2. Get single device detail (supports lookup by id, slug, or name case-insensitively)
agentApiRouter.get('/devices/:id', requireScope('devices:read'), async (c) => {
  const auth = c.get('agentAuth');
  const origin = new URL(c.req.url).origin;
  const rootDomain = c.env.ROOT_DOMAIN || 'b1uegrey.xyz';

  const row = await resolveUserDevice(c.env.DB, auth.userId, c.req.param('id'), rootDomain);
  if (!row) return c.json({ ok: false, error: '设备不存在或无权限' }, 404);

  const onlineRes = await fetchOnlineMap(c.env, auth.userId, origin);
  const live = onlineRes.map.get(row.id);
  const lanIps = live?.sysinfo?.lan_ips?.length
    ? live.sysinfo.lan_ips
    : parseJsonArray<string>(row.lan_ips_json);
  const screens = live?.sysinfo?.screens || parseJsonArray(row.screens_json);
  const hardware = parseHardwareInfo(live?.sysinfo?.hardware, row.hardware_json);
  const slug = row.slug || '';

  return c.json({
    ok: true,
    device: {
      id: row.id,
      name: row.name,
      slug,
      domain: slug ? `r-${slug}.${rootDomain}` : '',
      group_name: row.group_name || '默认分组',
      remark: row.remark || '',
      os: live?.sysinfo?.os || row.os,
      arch: live?.sysinfo?.arch || row.arch,
      hostname: live?.sysinfo?.hostname || row.hostname,
      ip_local: live?.sysinfo?.ip_local || row.ip_local || '',
      lan_ips: lanIps,
      lan_port: live?.sysinfo?.lan_port || row.lan_port || 0,
      ssh_port: live?.sysinfo?.ssh_port || row.ssh_port || 22,
      has_display: live?.sysinfo?.has_display !== undefined ? live.sysinfo.has_display : row.has_display === 1,
      has_rdp: live?.sysinfo?.has_rdp !== undefined ? live.sysinfo.has_rdp : row.has_rdp === 1,
      has_vnc: live?.sysinfo?.has_vnc !== undefined ? live.sysinfo.has_vnc : row.has_vnc === 1,
      has_ffmpeg: live?.sysinfo?.has_ffmpeg !== undefined ? live.sysinfo.has_ffmpeg : row.has_ffmpeg === 1,
      has_saved_ssh_creds: Boolean(row.ssh_creds_enc),
      has_saved_rdp_creds: Boolean(row.rdp_creds_enc),
      has_saved_vnc_creds: Boolean(row.vnc_creds_enc),
      screens,
      agent_version: live?.sysinfo?.agent_version || row.agent_version,
      online: Boolean(live),
      via_edge_do: Boolean(live?.via_edge_do),
      hardware,
      connected_at: live?.connected_at || 0,
      last_seen_at: live?.last_seen || row.last_seen_at,
      created_at: row.created_at,
    },
  });
});

// 3. Execute a command remotely on a device via active ECS relay `/internal/exec`
agentApiRouter.post('/devices/:id/exec', requireScope('devices:exec'), async (c) => {
  const auth = c.get('agentAuth');
  const origin = new URL(c.req.url).origin;
  const rootDomain = c.env.ROOT_DOMAIN || 'b1uegrey.xyz';

  const row = await resolveUserDevice(c.env.DB, auth.userId, c.req.param('id'), rootDomain);
  if (!row) return c.json({ ok: false, error: '设备不存在或无权限' }, 404);

  const body = await c.req.json().catch(() => null);
  const cmd = body && typeof body.cmd === 'string' ? body.cmd.trim() : '';
  if (!cmd) {
    return c.json({ ok: false, error: '缺少必填参数 cmd' }, 400);
  }

  const active = await getActiveRelayConfig(c.env, origin);
  if (active.isFallbackDO) {
    return c.json(
      {
        ok: false,
        device_id: row.id,
        device_name: row.name,
        stdout: '',
        stderr: '',
        exit_code: -1,
        duration_ms: 0,
        error: '当前处于无 ECS 应急模式，暂不支持远程命令执行',
      },
      503
    );
  }

  const timeoutSec = Math.min(300, Math.max(1, parseInt(String(body.timeout_sec ?? 30), 10) || 30));
  const shell = typeof body.shell === 'string' ? body.shell.trim() : '';
  const cwd = typeof body.cwd === 'string' ? body.cwd.trim() : '';

  const clientIp = c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || '';
  try {
    await c.env.DB.prepare(
      'INSERT INTO audit_logs (id, user_id, device_id, action, mode, client_ip, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
      .bind('aud_' + randomHex(6), auth.userId, row.id, 'agent-exec', 'agent-api', clientIp, Date.now())
      .run();
  } catch {}

  const startMs = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), (timeoutSec + 10) * 1000);

  try {
    const res = await fetch(`${active.httpUrl}/internal/exec`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Relay-Secret': active.relaySecret,
      },
      body: JSON.stringify({
        device_id: row.id,
        owner_id: auth.userId,
        cmd,
        shell,
        cwd,
        timeout_sec: timeoutSec,
      }),
      signal: controller.signal,
    });
    clearTimeout(timer);

    const data: any = await res.json().catch(() => ({ error: `ECS 返回异常 (${res.status})` }));
    const durationMs = typeof data.duration_ms === 'number' ? data.duration_ms : Date.now() - startMs;

    if (!res.ok) {
      return c.json(
        {
          ok: false,
          device_id: row.id,
          device_name: row.name,
          stdout: String(data.stdout ?? ''),
          stderr: String(data.stderr ?? ''),
          exit_code: typeof data.exit_code === 'number' ? data.exit_code : -1,
          duration_ms: durationMs,
          error: String(data.error || `远程执行失败 (${res.status})`),
        },
        res.status as any
      );
    }

    const ok = data.ok !== undefined ? Boolean(data.ok) : !data.error;
    const responsePayload: Record<string, unknown> = {
      ok,
      device_id: row.id,
      device_name: row.name,
      stdout: String(data.stdout ?? ''),
      stderr: String(data.stderr ?? ''),
      exit_code: typeof data.exit_code === 'number' ? data.exit_code : 0,
      duration_ms: durationMs,
    };
    if (data.error) responsePayload.error = String(data.error);
    return c.json(responsePayload);
  } catch (e: any) {
    clearTimeout(timer);
    return c.json(
      {
        ok: false,
        device_id: row.id,
        device_name: row.name,
        stdout: '',
        stderr: '',
        exit_code: -1,
        duration_ms: Date.now() - startMs,
        error: e?.name === 'AbortError' ? `命令执行超时 (${timeoutSec}s)` : e?.message || '连接 ECS 执行命令失败',
      },
      502
    );
  }
});

// 4. Read decrypted per-device credentials (requires `creds:read` scope)
agentApiRouter.get('/devices/:id/credentials', requireScope('creds:read'), async (c) => {
  const auth = c.get('agentAuth');
  const rootDomain = c.env.ROOT_DOMAIN || 'b1uegrey.xyz';

  const row = await resolveUserDevice(c.env.DB, auth.userId, c.req.param('id'), rootDomain);
  if (!row) return c.json({ ok: false, error: '设备不存在或无权限' }, 404);

  const jwtSecret = resolveJwtSecret(c);
  if (!jwtSecret) return c.json({ ok: false, error: '服务端未配置 JWT_SECRET' }, 500);
  const vaultSecret = c.env.VAULT_SECRET || jwtSecret;

  const clientIp = c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || '';
  try {
    await c.env.DB.prepare(
      'INSERT INTO audit_logs (id, user_id, device_id, action, mode, client_ip, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
      .bind('aud_' + randomHex(6), auth.userId, row.id, 'agent-creds', 'agent-api', clientIp, Date.now())
      .run();
  } catch {}

  const [vnc, ssh, rdp] = await Promise.all([
    decryptVaultJson<{ username?: string; password?: string }>(row.vnc_creds_enc, vaultSecret, jwtSecret),
    decryptVaultJson<{ username?: string; password?: string; private_key?: string; port?: number }>(
      row.ssh_creds_enc,
      vaultSecret,
      jwtSecret
    ),
    decryptVaultJson<{ username?: string; password?: string; domain?: string; security?: string }>(
      row.rdp_creds_enc,
      vaultSecret,
      jwtSecret
    ),
  ]);

  return c.json({
    ok: true,
    device_id: row.id,
    device_name: row.name,
    ssh,
    vnc,
    rdp,
  });
});
