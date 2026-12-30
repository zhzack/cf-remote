import { Hono } from 'hono';
import { Env, UserSession, DeviceRow, SysInfoPayload, HardwareInfo } from '../types';
import { requireAuth, extractCandidateTokens, resolveJwtSecret, checkJwtAccess } from '../auth';
import { verify } from 'hono/jwt';
import {
  buildICEServers,
  decryptVaultJson,
  encryptVaultJson,
  generatePairCode,
  randomHex,
  sha256Hex,
  signRelayTicket,
} from '../crypto';
import { getActiveRelayConfig, getEmergencyDOClientWsUrl, getEmergencyDOWsUrl, slugifyName } from '../relayResolver';
import { dispatchUserWebhook } from '../webhook';
import { syncForwardsToActiveRelay } from './forwards';

export const devicesRouter = new Hono<{ Bindings: Env; Variables: { user: UserSession; token: string } }>();

function isBlockedSshProbeHost(rawHost: string): boolean {
  const host = rawHost.trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '0.0.0.0' || host === '::' || host === '::1') return true;
  if (/^0+:0+:0+:0+:0+:0+:0+:[01]$/.test(host)) return true;
  if (host.startsWith('127.')) return true;
  if (host.startsWith('169.254.')) return true;
  if (host.startsWith('fe80:')) return true;
  if (host.startsWith('::ffff:')) {
    const mapped = host.slice('::ffff:'.length);
    if (mapped === '0.0.0.0' || mapped.startsWith('127.') || mapped.startsWith('169.254.')) {
      return true;
    }
  }
  return false;
}

export interface RelayOnlineEntry {
  device_id: string;
  owner_id: string;
  connected_at: number;
  last_seen: number;
  remote_addr: string;
  sysinfo?: SysInfoPayload;
  via_edge_do?: boolean;
}

export function parseHardwareInfo(liveHw?: HardwareInfo, savedJson?: string): HardwareInfo | null {
  if (liveHw && typeof liveHw === 'object') return liveHw;
  if (savedJson) {
    try {
      const parsed = JSON.parse(savedJson);
      if (parsed && typeof parsed === 'object') return parsed as HardwareInfo;
    } catch {}
  }
  return null;
}

export async function fetchOnlineMap(
  env: Env,
  ownerId: string,
  origin: string
): Promise<{ map: Map<string, RelayOnlineEntry>; relayOk: boolean; activeRelayName: string; isFallbackDO: boolean }> {
  const active = await getActiveRelayConfig(env, origin);
  const map = new Map<string, RelayOnlineEntry>();
  let relayOk = false;

  if (!active.isFallbackDO) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3000);
      const res = await fetch(`${active.httpUrl}/internal/online?owner_id=${encodeURIComponent(ownerId)}`, {
        headers: { 'X-Relay-Secret': active.relaySecret },
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (res.ok) {
        relayOk = true;
        const data = (await res.json()) as { devices?: RelayOnlineEntry[] };
        for (const d of data.devices || []) map.set(d.device_id, d);
      }
    } catch {}
  }

  // Merge any devices currently connected via Cloudflare Edge DO emergency fallback
  try {
    const stub = env.EDGE_RELAY.get(env.EDGE_RELAY.idFromName('global'));
    const res = await stub.fetch(`https://edge-relay/internal/online?owner_id=${encodeURIComponent(ownerId)}`);
    if (res.ok) {
      const data = (await res.json()) as { devices?: RelayOnlineEntry[] };
      for (const d of data.devices || []) {
        if (!map.has(d.device_id)) {
          map.set(d.device_id, { ...d, via_edge_do: true });
        }
      }
      if (active.isFallbackDO) relayOk = true;
    }
  } catch {}

  return { map, relayOk, activeRelayName: active.name, isFallbackDO: active.isFallbackDO };
}

async function allocateUniqueSlug(db: D1Database, preferred: string): Promise<string> {
  const base = slugifyName(preferred, 'dev');
  for (let i = 0; i < 8; i++) {
    const cand = i === 0 ? base : `${base}-${randomHex(2)}`;
    const exists = await db.prepare('SELECT id FROM devices WHERE slug = ?').bind(cand).first();
    if (!exists) return cand;
  }
  return 'dev-' + randomHex(3);
}

function expandIPv6Prefix64(ip: string): string {
  const clean = ip.trim().toLowerCase().split('%')[0];
  if (!clean.includes(':')) return '';
  const halves = clean.split('::');
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length > 1 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = Math.max(0, 8 - left.length - right.length);
  const full = [...left, ...Array(missing).fill('0'), ...right].slice(0, 8);
  return full
    .slice(0, 4)
    .map((h) => h.padStart(4, '0'))
    .join(':');
}

function samePublicNetwork(a: string, b: string): boolean {
  if (!a || !b) return false;
  const na = a.trim().toLowerCase();
  const nb = b.trim().toLowerCase();
  if (na === nb) return true;
  if (na.includes(':') && nb.includes(':')) {
    const pa = expandIPv6Prefix64(na);
    const pb = expandIPv6Prefix64(nb);
    return Boolean(pa && pb && pa === pb);
  }
  return false;
}

function privateSubnet24(ip: string): string {
  const m = /^(\d+\.\d+\.\d+)\.\d+$/.exec((ip || '').trim());
  if (!m) return '';
  const p = m[1];
  if (p.startsWith('192.168.') || p.startsWith('10.') || /^172\.(1[6-9]|2\d|3[0-1])\./.test(p)) {
    return p;
  }
  return '';
}

// 1. List user devices merged with live online status + dedicated r-<slug> domain + LAN hint
devicesRouter.get('/', requireAuth, async (c) => {
  const user = c.get('user');
  const origin = new URL(c.req.url).origin;
  const rootDomain = c.env.ROOT_DOMAIN || 'b1uegrey.xyz';
  const clientIp = c.req.header('cf-connecting-ip') || '';

  const [dbRes, onlineRes, svcRes] = await Promise.all([
    c.env.DB.prepare('SELECT * FROM devices WHERE user_id = ? ORDER BY updated_at DESC').bind(user.id).all<DeviceRow>(),
    fetchOnlineMap(c.env, user.id, origin),
    c.env.DB.prepare('SELECT device_id, COUNT(*) as cnt FROM device_services WHERE user_id = ? AND enabled = 1 GROUP BY device_id')
      .bind(user.id)
      .all<{ device_id: string; cnt: number }>(),
  ]);

  const svcCountMap = new Map<string, number>();
  for (const s of svcRes.results || []) svcCountMap.set(s.device_id, s.cnt);

  // Collect private /24 subnets of any online device that directly matches clientIp (bridges IPv4/IPv6 dual-stack on the same router)
  const matchedSubnets = new Set<string>();
  for (const row of dbRes.results || []) {
    const live = onlineRes.map.get(row.id);
    if (!live) continue;
    const pub = live.remote_addr || row.public_ip || '';
    if (samePublicNetwork(clientIp, pub)) {
      const ips: string[] = live.sysinfo?.lan_ips?.length
        ? live.sysinfo.lan_ips
        : (() => {
            try {
              return JSON.parse(row.lan_ips_json || '[]');
            } catch {
              return [];
            }
          })();
      if (live.sysinfo?.ip_local) ips.push(live.sysinfo.ip_local);
      for (const ip of ips) {
        const sub = privateSubnet24(ip);
        if (sub) matchedSubnets.add(sub);
      }
    }
  }

  const devices = await Promise.all(
    (dbRes.results || []).map(async (row) => {
      let slug = row.slug;
      if (!slug) {
        slug = await allocateUniqueSlug(c.env.DB, row.name || row.hostname || row.id);
        try {
          await c.env.DB.prepare('UPDATE devices SET slug = ? WHERE id = ?').bind(slug, row.id).run();
        } catch {}
      }

      const live = onlineRes.map.get(row.id);
      let screens = [];
      try {
        screens = JSON.parse(row.screens_json || '[]');
      } catch {}
      if (live?.sysinfo?.screens) screens = live.sysinfo.screens;

      let lanIps: string[] = [];
      try {
        lanIps = JSON.parse(row.lan_ips_json || '[]');
      } catch {}
      if (live?.sysinfo?.lan_ips?.length) lanIps = live.sysinfo.lan_ips;

      let macAddresses: string[] = [];
      try {
        macAddresses = JSON.parse(row.mac_addresses_json || '[]');
      } catch {}
      if (live?.sysinfo?.mac_addresses?.length) {
        macAddresses = live.sysinfo.mac_addresses;
        const liveMacJson = JSON.stringify(macAddresses);
        if (liveMacJson !== (row.mac_addresses_json || '[]')) {
          c.executionCtx.waitUntil(
            c.env.DB.prepare('UPDATE devices SET mac_addresses_json = ? WHERE id = ?')
              .bind(liveMacJson, row.id)
              .run()
              .catch(() => {})
          );
        }
      }

      const publicIp = live?.remote_addr || row.public_ip || '';
      const directMatch = samePublicNetwork(clientIp, publicIp);
      const localIp = live?.sysinfo?.ip_local || row.ip_local || '';
      const allLan = localIp ? [...lanIps, localIp] : lanIps;
      // Dual-stack bridge: e.g., Win11 connected via home IPv4 while Mac/NAS connected via home IPv6 /64 on the same 192.168.68.x LAN
      const dualStackLanMatch =
        Boolean(live) &&
        matchedSubnets.size > 0 &&
        allLan.some((ip) => matchedSubnets.has(privateSubnet24(ip)));
      const sameLanHint = directMatch || dualStackLanMatch;
      const hardware = parseHardwareInfo(live?.sysinfo?.hardware, row.hardware_json);

      return {
        id: row.id,
        name: row.name,
        slug,
        domain: `r-${slug}.${rootDomain}`,
        group_name: row.group_name || '默认分组',
        remark: row.remark || '',
        os: live?.sysinfo?.os || row.os,
        arch: live?.sysinfo?.arch || row.arch,
        hostname: live?.sysinfo?.hostname || row.hostname,
        ip_local: localIp,
        lan_ips: lanIps,
        mac_addresses: macAddresses,
        lan_port: live?.sysinfo?.lan_port || row.lan_port || 0,
        ssh_port: live?.sysinfo?.ssh_port || row.ssh_port || 22,
        ip_public: publicIp,
        same_lan_hint: sameLanHint,
        has_display: live?.sysinfo?.has_display !== undefined ? live.sysinfo.has_display : row.has_display === 1,
        has_vnc: live?.sysinfo?.has_vnc !== undefined ? live.sysinfo.has_vnc : row.has_vnc === 1,
        has_rdp: live?.sysinfo?.has_rdp !== undefined ? live.sysinfo.has_rdp : row.has_rdp === 1,
        has_saved_vnc_creds: Boolean(row.vnc_creds_enc),
        has_saved_ssh_creds: Boolean(row.ssh_creds_enc),
        has_saved_rdp_creds: Boolean(row.rdp_creds_enc),
        has_ffmpeg: live?.sysinfo?.has_ffmpeg !== undefined ? live.sysinfo.has_ffmpeg : row.has_ffmpeg === 1,
        screens,
        hardware,
        cpu_cores: live?.sysinfo?.cpu_cores || hardware?.cpu_cores || 0,
        agent_version: live?.sysinfo?.agent_version || row.agent_version,
        service_count: svcCountMap.get(row.id) || 0,
        online: Boolean(live),
        via_edge_do: Boolean(live?.via_edge_do),
        connected_at: live?.connected_at || 0,
        last_seen_at: live?.last_seen || row.last_seen_at,
        created_at: row.created_at,
      };
    })
  );

  devices.sort((a, b) => Number(b.online) - Number(a.online) || (b.last_seen_at || 0) - (a.last_seen_at || 0));

  return c.json({
    devices,
    relay_ok: onlineRes.relayOk,
    active_relay_name: onlineRes.activeRelayName,
    is_fallback_do: onlineRes.isFallbackDO,
  });
});

// 1b. Fetch a single device by its dedicated subdomain slug (for r-<slug>.b1uegrey.xyz)
devicesRouter.get('/by-slug/:slug', requireAuth, async (c) => {
  const user = c.get('user');
  const slug = slugifyName(c.req.param('slug').replace(/^r-/, ''), '');
  const row = await c.env.DB.prepare('SELECT * FROM devices WHERE slug = ? AND user_id = ?')
    .bind(slug, user.id)
    .first<DeviceRow>();
  if (!row) return c.json({ error: '未找到该专属域名对应的设备' }, 404);

  const origin = new URL(c.req.url).origin;
  const onlineRes = await fetchOnlineMap(c.env, user.id, origin);
  const live = onlineRes.map.get(row.id);

  return c.json({
    device: {
      id: row.id,
      name: row.name,
      slug: row.slug,
      os: live?.sysinfo?.os || row.os,
      arch: live?.sysinfo?.arch || row.arch,
      hostname: live?.sysinfo?.hostname || row.hostname,
      ip_local: live?.sysinfo?.ip_local || row.ip_local,
      ssh_port: live?.sysinfo?.ssh_port || row.ssh_port || 22,
      has_display: live?.sysinfo?.has_display !== undefined ? live.sysinfo.has_display : row.has_display === 1,
      has_vnc: live?.sysinfo?.has_vnc !== undefined ? live.sysinfo.has_vnc : row.has_vnc === 1,
      has_rdp: live?.sysinfo?.has_rdp !== undefined ? live.sysinfo.has_rdp : row.has_rdp === 1,
      online: Boolean(live),
      via_edge_do: Boolean(live?.via_edge_do),
    },
  });
});

// 2. Generate 15-minute pairing code + zero-local-file one-line install commands
devicesRouter.post('/pair-code', requireAuth, async (c) => {
  const user = c.get('user');
  const body = await c.req.json().catch(() => ({}));
  const groupName = String(body.group_name || '默认分组').trim() || '默认分组';
  const deviceSlug = body.slug ? slugifyName(String(body.slug).replace(/^r-/, ''), '') : '';
  const asService = body.service !== false;
  const code = generatePairCode();
  const now = Date.now();
  const expiresAt = now + 15 * 60 * 1000;

  await c.env.DB.prepare(
    'INSERT INTO pairing_codes (code, user_id, group_name, device_slug, expires_at, used_at, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)'
  )
    .bind(code, user.id, groupName, deviceSlug, expiresAt, now)
    .run();

  const origin = new URL(c.req.url).origin;
  const qs = `code=${code}${deviceSlug ? `&slug=${encodeURIComponent(deviceSlug)}` : ''}&service=${asService ? '1' : '0'}`;
  const qsFg = `code=${code}${deviceSlug ? `&slug=${encodeURIComponent(deviceSlug)}` : ''}&service=0`;

  return c.json({
    code,
    group_name: groupName,
    expires_at: expiresAt,
    control_url: origin,
    commands: {
      windows: `irm "${origin}/install.ps1?${qs}" | iex`,
      macos: `curl -fsSL "${origin}/install.sh?${qs}" | bash`,
      linux: `curl -fsSL "${origin}/install.sh?${qs}" | bash`,
      windows_fg: `irm "${origin}/install.ps1?${qsFg}" | iex`,
      unix_fg: `curl -fsSL "${origin}/install.sh?${qsFg}" | bash`,
    },
  });
});

// 3. Agent registers itself with pairing code (atomic single-use claim)
devicesRouter.post('/register', async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || !body.code) return c.json({ error: '缺少配对码 code' }, 400);

  const code = String(body.code).trim().toUpperCase();
  const now = Date.now();
  const claim = await c.env.DB.prepare(
    'UPDATE pairing_codes SET used_at = ? WHERE code = ? AND used_at = 0 AND expires_at > ?'
  )
    .bind(now, code, now)
    .run();

  if (!claim.meta || claim.meta.changes !== 1) {
    const existing = await c.env.DB.prepare('SELECT used_at, expires_at FROM pairing_codes WHERE code = ?')
      .bind(code)
      .first<{ used_at: number; expires_at: number }>();
    if (!existing) return c.json({ error: '配对码不存在' }, 404);
    if (existing.used_at > 0) return c.json({ error: '该配对码已被使用，请重新生成' }, 400);
    return c.json({ error: '配对码已过期，请重新生成' }, 400);
  }

  const pairRow = await c.env.DB.prepare('SELECT * FROM pairing_codes WHERE code = ?')
    .bind(code)
    .first<{
      code: string;
      user_id: string;
      group_name: string;
      device_slug: string;
      expires_at: number;
      used_at: number;
    }>();
  if (!pairRow) return c.json({ error: '配对码不存在' }, 404);

  const sysinfo: SysInfoPayload = body.sysinfo || {};
  const deviceId = 'dev_' + randomHex(8);
  const deviceSecret = 'sec_' + randomHex(24);
  const secretHash = await sha256Hex(deviceSecret);
  const name = String(body.name || sysinfo.hostname || '未命名设备').trim().slice(0, 64);
  const preferredSlug = String(body.slug || pairRow.device_slug || name);
  const slug = await allocateUniqueSlug(c.env.DB, preferredSlug);
  const publicIp = c.req.header('cf-connecting-ip') || '';

  const hardwareJson = sysinfo.hardware ? JSON.stringify(sysinfo.hardware) : '';

  await c.env.DB.prepare(
    `INSERT INTO devices
     (id, user_id, name, slug, group_name, remark, secret_hash, os, arch, hostname, ip_local, public_ip, lan_ips_json, mac_addresses_json, lan_port, ssh_port, has_display, has_ffmpeg, screens_json, hardware_json, agent_version, last_seen_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      deviceId,
      pairRow.user_id,
      name,
      slug,
      pairRow.group_name || '默认分组',
      secretHash,
      sysinfo.os || '',
      sysinfo.arch || '',
      sysinfo.hostname || '',
      sysinfo.ip_local || '',
      publicIp,
      JSON.stringify(sysinfo.lan_ips || []),
      JSON.stringify(sysinfo.mac_addresses || []),
      sysinfo.lan_port || 0,
      sysinfo.ssh_port || 22,
      sysinfo.has_display === false ? 0 : 1,
      sysinfo.has_ffmpeg ? 1 : 0,
      JSON.stringify(sysinfo.screens || []),
      hardwareJson,
      sysinfo.agent_version || '',
      now,
      now,
      now
    )
    .run();

  const origin = new URL(c.req.url).origin;
  const active = await getActiveRelayConfig(c.env, origin);

  c.executionCtx.waitUntil(
    dispatchUserWebhook(c.env, pairRow.user_id, 'pair', {
      device_id: deviceId,
      name,
      slug,
      domain: `r-${slug}.${c.env.ROOT_DOMAIN || 'b1uegrey.xyz'}`,
      os: sysinfo.os || '',
      ip_local: sysinfo.ip_local || '',
      public_ip: publicIp,
    })
  );

  return c.json({
    device_id: deviceId,
    device_secret: deviceSecret,
    name,
    slug,
    relay_ws_url: active.wsUrl,
  });
});

// 4. Agent exchanges device_id + device_secret for active relay node ticket + emergency DO fallback URL
devicesRouter.post('/agent-ticket', async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || !body.device_id || !body.device_secret) {
    return c.json({ error: '缺少 device_id 或 device_secret' }, 400);
  }

  const deviceId = String(body.device_id).trim();
  const deviceSecret = String(body.device_secret).trim();
  const row = await c.env.DB.prepare('SELECT * FROM devices WHERE id = ?').bind(deviceId).first<DeviceRow>();
  if (!row) return c.json({ error: '设备不存在或已被解绑' }, 404);

  const hash = await sha256Hex(deviceSecret);
  if (hash !== row.secret_hash) return c.json({ error: '设备密钥校验失败' }, 401);

  const now = Date.now();
  const publicIp = c.req.header('cf-connecting-ip') || row.public_ip || '';
  const sysinfo: SysInfoPayload | undefined = body.sysinfo;
  if (sysinfo) {
    const hardwareJson = sysinfo.hardware ? JSON.stringify(sysinfo.hardware) : row.hardware_json || '';
    const macAddressesJson =
      sysinfo.mac_addresses && sysinfo.mac_addresses.length > 0
        ? JSON.stringify(sysinfo.mac_addresses)
        : row.mac_addresses_json || '[]';
    await c.env.DB.prepare(
      `UPDATE devices
       SET os = ?, arch = ?, hostname = ?, ip_local = ?, public_ip = ?, lan_ips_json = ?, mac_addresses_json = ?, lan_port = ?, ssh_port = ?, has_display = ?, has_vnc = ?, has_rdp = ?, has_ffmpeg = ?, screens_json = ?, hardware_json = ?, agent_version = ?, last_seen_at = ?, updated_at = ?
       WHERE id = ?`
    )
      .bind(
        sysinfo.os || row.os,
        sysinfo.arch || row.arch,
        sysinfo.hostname || row.hostname,
        sysinfo.ip_local || row.ip_local,
        publicIp,
        JSON.stringify(sysinfo.lan_ips || []),
        macAddressesJson,
        sysinfo.lan_port || row.lan_port || 0,
        sysinfo.ssh_port || row.ssh_port || 22,
        sysinfo.has_display === false ? 0 : 1,
        sysinfo.has_vnc ? 1 : 0,
        sysinfo.has_rdp ? 1 : 0,
        sysinfo.has_ffmpeg ? 1 : 0,
        JSON.stringify(sysinfo.screens || []),
        hardwareJson,
        sysinfo.agent_version || row.agent_version,
        now,
        now,
        deviceId
      )
      .run();
  } else {
    await c.env.DB.prepare('UPDATE devices SET public_ip = ?, last_seen_at = ? WHERE id = ?').bind(publicIp, now, deviceId).run();
  }

  const origin = new URL(c.req.url).origin;
  const active = await getActiveRelayConfig(c.env, origin);
  const exp = Math.floor(now / 1000) + 12 * 3600;
  const token = await signRelayTicket(
    {
      kind: 'agent',
      device_id: row.id,
      owner_id: row.user_id,
      name: row.name,
      exp,
    },
    active.relaySecret
  );

  return c.json({
    token,
    relay_ws_url: active.wsUrl,
    direct_ws_url: active.directWsUrl || '',
    direct_tls_ws_url: active.directTlsWsUrl || '',
    direct_tls_pin: active.directTlsPin || '',
    fallback_ws_url: getEmergencyDOWsUrl(origin),
    node_name: active.name,
    expires_at: exp * 1000,
  });
});

// 5. Resolve SSH target for `remote-agent ssh-proxy <r-slug.b1uegrey.xyz>` (supports SSO Bearer OR paired Agent auth)
devicesRouter.get('/resolve-ssh', async (c) => {
  let userId = '';

  // Auth option 1: SSO JWT Bearer
  const candidateTokens = extractCandidateTokens(c);
  if (candidateTokens.length > 0) {
    const jwtSecret = resolveJwtSecret(c);
    if (!jwtSecret) {
      return c.json({ error: '服务端未配置 JWT_SECRET，已拒绝鉴权' }, 500);
    }
    for (const tk of candidateTokens) {
      try {
        const p: any = await verify(tk, jwtSecret, 'HS256');
        if (p && p.sub) {
          const access = checkJwtAccess(p);
          if (!access.ok) {
            return c.json({ error: access.error }, 403);
          }
          userId = String(p.sub);
          break;
        }
      } catch {}
    }
  }

  // Auth option 2: Paired local Agent credentials (zero extra login on your own PC!)
  if (!userId) {
    const devId = c.req.header('X-Device-Id') || '';
    const devSec = c.req.header('X-Device-Secret') || '';
    if (devId && devSec) {
      const caller = await c.env.DB.prepare('SELECT user_id, secret_hash FROM devices WHERE id = ?')
        .bind(devId)
        .first<{ user_id: string; secret_hash: string }>();
      if (caller && (await sha256Hex(devSec)) === caller.secret_hash) {
        userId = caller.user_id;
      }
    }
  }

  if (!userId) return c.json({ error: '未鉴权：请先在本机配对 remote-agent 或设置 CF_REMOTE_TOKEN' }, 401);

  const hostRaw = (c.req.query('host') || '').trim().toLowerCase();
  const rootDomain = (c.env.ROOT_DOMAIN || 'b1uegrey.xyz').toLowerCase();
  let slug = hostRaw;
  if (slug.endsWith('.' + rootDomain)) {
    slug = slug.slice(0, -(rootDomain.length + 1));
  }
  slug = slug.replace(/^r-/, '');

  const row = await c.env.DB.prepare('SELECT * FROM devices WHERE (slug = ? OR id = ?) AND user_id = ?')
    .bind(slug, hostRaw, userId)
    .first<DeviceRow>();
  if (!row) return c.json({ error: `未找到设备: ${hostRaw}` }, 404);

  const origin = new URL(c.req.url).origin;
  const onlineRes = await fetchOnlineMap(c.env, userId, origin);
  const live = onlineRes.map.get(row.id);

  const sshPort = live?.sysinfo?.ssh_port || row.ssh_port || 22;
  const requestedPortRaw = parseInt(c.req.query('port') || '0', 10) || 0;
  const targetPort = requestedPortRaw > 0 && requestedPortRaw <= 65535 ? requestedPortRaw : sshPort;

  const active = await getActiveRelayConfig(c.env, origin);
  const exp = Math.floor(Date.now() / 1000) + 300;
  const token = await signRelayTicket(
    {
      kind: 'ssh_tcp',
      device_id: row.id,
      user_id: userId,
      port: targetPort,
      exp,
    },
    active.relaySecret
  );

  let lanIps: string[] = [];
  try {
    lanIps = JSON.parse(row.lan_ips_json || '[]');
  } catch {}
  if (live?.sysinfo?.lan_ips?.length) lanIps = live.sysinfo.lan_ips;

  const useEdgeDo = Boolean(live?.via_edge_do) || active.isFallbackDO;
  const wsUrl = useEdgeDo
    ? `${origin.replace(/^http/, 'ws')}/api/edge-ws/ssh-tcp`
    : `${active.wsUrl}/ws/ssh-tcp`;
  const directWsUrl = !useEdgeDo && active.directWsUrl ? `${active.directWsUrl}/ws/ssh-tcp` : '';
  const directTlsWsUrl = !useEdgeDo && active.directTlsWsUrl ? `${active.directTlsWsUrl}/ws/ssh-tcp` : '';

  // Also issue a P2P XTCP signaling ticket so tcp-proxy / rdp can punch direct China-to-China UDP/SCTP P2P first!
  const p2pSessionId = 'p2p_' + randomHex(6);
  const p2pToken = await signRelayTicket(
    {
      kind: 'client',
      session_id: p2pSessionId,
      device_id: row.id,
      user_id: userId,
      mode: 'tcp_p2p',
      exp,
    },
    active.relaySecret
  );
  const iceServers = await buildICEServers(userId, active.turnHost, active.turnPort, active.turnSecret, 24 * 3600);

  return c.json({
    device_id: row.id,
    slug: row.slug,
    lan_ips: lanIps,
    lan_port: live?.sysinfo?.lan_port || row.lan_port || 0,
    ssh_port: sshPort,
    ws_url: wsUrl,
    direct_ws_url: directWsUrl,
    direct_tls_ws_url: directTlsWsUrl,
    direct_tls_pin: !useEdgeDo ? active.directTlsPin : '',
    token,
    p2p_token: p2pToken,
    p2p_ws_base: useEdgeDo ? getEmergencyDOClientWsUrl(origin) : active.wsUrl,
    p2p_direct_ws: !useEdgeDo ? active.directWsUrl : '',
    p2p_direct_tls_ws: !useEdgeDo ? active.directTlsWsUrl : '',
    ice_servers: iceServers,
  });
});

// 6. SSH Probe (connectivity + banner check before one-click SSH deploy)
devicesRouter.post('/ssh-probe', requireAuth, async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || !body.host) return c.json({ error: '请填写主机地址' }, 400);

  const host = String(body.host).trim();
  if (isBlockedSshProbeHost(host)) {
    return c.json({ error: '禁止探测回环、链路本地或元数据地址' }, 400);
  }
  const port = Math.min(65535, Math.max(1, parseInt(String(body.port || 22), 10) || 22));

  const origin = new URL(c.req.url).origin;
  const active = await getActiveRelayConfig(c.env, origin);
  if (active.isFallbackDO) {
    return c.json({ error: '当前处于无 ECS 应急模式，无法从 ECS 发起直连 SSH 探测' }, 400);
  }

  try {
    const res = await fetch(`${active.httpUrl}/internal/ssh-probe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Relay-Secret': active.relaySecret,
      },
      body: JSON.stringify({
        host,
        port,
        timeout_ms: 4000,
      }),
    });
    return c.json(await res.json());
  } catch (e: any) {
    return c.json({ open: false, error: e.message || '探测失败' }, 502);
  }
});

// 7. One-click SSH Remote Deploy (streams SSE logs from ECS or LAN Jump-Host Agent; credentials NEVER stored!)
devicesRouter.post('/ssh-deploy', requireAuth, async (c) => {
  const user = c.get('user');
  const body = await c.req.json().catch(() => null);
  if (!body || !body.host || !body.username) {
    return c.json({ error: '请填写目标 IP/主机与 SSH 用户名' }, 400);
  }
  if (!body.password && !body.private_key) {
    return c.json({ error: '请提供 SSH 密码或私钥' }, 400);
  }

  const jumpDeviceId = body.jump_device_id ? String(body.jump_device_id).trim() : '';
  if (jumpDeviceId) {
    const jumpDev = await c.env.DB.prepare('SELECT id FROM devices WHERE id = ? AND user_id = ?')
      .bind(jumpDeviceId, user.id)
      .first();
    if (!jumpDev) {
      return c.json({ error: '跳板机设备不存在或无权限' }, 404);
    }
  }

  const origin = new URL(c.req.url).origin;
  const active = await getActiveRelayConfig(c.env, origin);
  if (active.isFallbackDO) {
    return c.json({ error: '请先在「中继节点管理」启用至少一台在线 ECS 中继节点' }, 400);
  }

  // Generate 10-minute one-time pairing code automatically
  const code = generatePairCode();
  const now = Date.now();
  const groupName = String(body.group_name || '默认分组').trim() || '默认分组';
  const slug = body.slug ? slugifyName(String(body.slug).replace(/^r-/, ''), '') : '';
  const deviceName = String(body.device_name || '').trim();
  const autostart = body.autostart !== false;

  await c.env.DB.prepare(
    'INSERT INTO pairing_codes (code, user_id, group_name, device_slug, expires_at, used_at, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)'
  )
    .bind(code, user.id, groupName, slug, now + 10 * 60 * 1000, now)
    .run();

  const qs = `code=${code}${deviceName ? `&name=${encodeURIComponent(deviceName)}` : ''}${slug ? `&slug=${encodeURIComponent(slug)}` : ''}&service=${autostart ? '1' : '0'}`;

  const deployPayload = {
    owner_id: user.id,
    host: String(body.host).trim(),
    port: Math.min(65535, Math.max(1, parseInt(String(body.port || 22), 10) || 22)),
    username: String(body.username).trim(),
    password: body.password ? String(body.password) : '',
    private_key: body.private_key ? String(body.private_key) : '',
    control_url: origin,
    pair_code: code,
    device_name: deviceName,
    device_slug: slug,
    autostart,
    jump_device_id: jumpDeviceId,
    install_sh_url: `${origin}/install.sh?${qs}`,
    install_ps1_url: `${origin}/install.ps1?${qs}`,
  };

  c.executionCtx.waitUntil(
    dispatchUserWebhook(c.env, user.id, 'ssh_deploy', {
      target_host: deployPayload.host,
      target_port: deployPayload.port,
      jump_device_id: deployPayload.jump_device_id || 'ecs-direct',
      user: user.username,
    })
  );

  const upstream = await fetch(`${active.httpUrl}/internal/ssh-deploy`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Relay-Secret': active.relaySecret,
    },
    body: JSON.stringify(deployPayload),
  });

  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
    },
  });
});

// 8. Update device metadata (including custom dedicated subdomain slug & ssh_port)
devicesRouter.patch('/:id', requireAuth, async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));

  const row = await c.env.DB.prepare('SELECT id FROM devices WHERE id = ? AND user_id = ?').bind(id, user.id).first();
  if (!row) return c.json({ error: '设备不存在或无权限' }, 404);

  const updates: string[] = [];
  const params: any[] = [];
  if (body.name !== undefined && String(body.name).trim()) {
    updates.push('name = ?');
    params.push(String(body.name).trim().slice(0, 64));
  }
  if (body.slug !== undefined && String(body.slug).trim()) {
    const cleanSlug = slugifyName(String(body.slug).replace(/^r-/, ''), '');
    if (!cleanSlug) return c.json({ error: '专属域名前缀格式无效' }, 400);
    updates.push('slug = ?');
    params.push(cleanSlug);
  }
  if (body.group_name !== undefined) {
    updates.push('group_name = ?');
    params.push(String(body.group_name).trim().slice(0, 32) || '默认分组');
  }
  if (body.remark !== undefined) {
    updates.push('remark = ?');
    params.push(String(body.remark).trim().slice(0, 200));
  }
  if (body.ssh_port !== undefined) {
    const p = parseInt(String(body.ssh_port), 10);
    if (p > 0 && p <= 65535) {
      updates.push('ssh_port = ?');
      params.push(p);
    }
  }

  if (updates.length > 0) {
    updates.push('updated_at = ?');
    params.push(Date.now(), id, user.id);
    try {
      await c.env.DB.prepare(`UPDATE devices SET ${updates.join(', ')} WHERE id = ? AND user_id = ?`).bind(...params).run();
    } catch (e: any) {
      if (String(e.message).includes('UNIQUE')) {
        return c.json({ error: '该专属域名前缀已被其他设备占用' }, 409);
      }
      throw e;
    }
  }
  return c.json({ success: true });
});

// 9. Delete device (cascade services & port forwards and reconcile ECS listeners)
devicesRouter.delete('/:id', requireAuth, async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM device_services WHERE device_id = ? AND user_id = ?').bind(id, user.id),
    c.env.DB.prepare('DELETE FROM device_port_forwards WHERE device_id = ? AND user_id = ?').bind(id, user.id),
    c.env.DB.prepare('DELETE FROM devices WHERE id = ? AND user_id = ?').bind(id, user.id),
  ]);
  await syncForwardsToActiveRelay(c.env, new URL(c.req.url).origin);
  return c.json({ success: true });
});

// 10. Create remote session ticket (automatically routes to active ECS Relay or CF Edge DO fallback!)
devicesRouter.post('/:id/connect', requireAuth, async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const rawMode = String(body.mode || 'full').toLowerCase();
  const mode =
    rawMode === 'terminal'
      ? 'terminal'
      : rawMode === 'ssh'
      ? 'ssh'
      : rawMode === 'view'
      ? 'view'
      : 'full';

  const row = await c.env.DB.prepare('SELECT * FROM devices WHERE id = ? AND user_id = ?')
    .bind(id, user.id)
    .first<DeviceRow>();
  if (!row) return c.json({ error: '设备不存在或无权限' }, 404);

  const origin = new URL(c.req.url).origin;
  const [active, onlineRes] = await Promise.all([
    getActiveRelayConfig(c.env, origin),
    fetchOnlineMap(c.env, user.id, origin),
  ]);
  const live = onlineRes.map.get(row.id);

  const sessionId = 'ses_' + randomHex(8);
  const iceServers = await buildICEServers(user.id, active.turnHost, active.turnPort, active.turnSecret, 24 * 3600);
  const exp = Math.floor(Date.now() / 1000) + 300;

  const token = await signRelayTicket(
    {
      kind: 'client',
      session_id: sessionId,
      device_id: row.id,
      user_id: user.id,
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
      .bind('aud_' + randomHex(6), user.id, row.id, 'connect', mode, ip, Date.now())
      .run();
  } catch {}

  if (mode !== 'view') {
    c.executionCtx.waitUntil(
      dispatchUserWebhook(c.env, user.id, 'connect', {
        device_id: row.id,
        device_name: row.name,
        mode,
        client_ip: ip,
        user: user.username,
      })
    );
  }

  const useEdgeDo = Boolean(live?.via_edge_do) || active.isFallbackDO;
  const relayWsUrl = useEdgeDo ? getEmergencyDOClientWsUrl(origin) : active.wsUrl;

  let screens = [];
  try {
    screens = JSON.parse(row.screens_json || '[]');
  } catch {}
  if (live?.sysinfo?.screens?.length) {
    screens = live.sysinfo.screens;
  }

  return c.json({
    session_id: sessionId,
    relay_ws_url: relayWsUrl,
    via_edge_do: useEdgeDo,
    token,
    ice_servers: iceServers,
    mode,
    device: {
      id: row.id,
      name: row.name,
      slug: row.slug || '',
      os: row.os,
      arch: row.arch,
      hostname: row.hostname,
      ssh_port: row.ssh_port || 22,
      has_display: row.has_display === 1,
      screens,
    },
  });
});

// 10b. Create a direct in-browser Native VNC (noVNC RFB-over-WSS) tunnel ticket
devicesRouter.post('/:id/vnc-ticket', requireAuth, async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const port = Math.min(65535, Math.max(1, parseInt(String(body.port || 5900), 10) || 5900));

  const row = await c.env.DB.prepare('SELECT * FROM devices WHERE id = ? AND user_id = ?')
    .bind(id, user.id)
    .first<DeviceRow>();
  if (!row) return c.json({ error: '设备不存在或无权限' }, 404);

  const origin = new URL(c.req.url).origin;
  const [active, onlineRes] = await Promise.all([
    getActiveRelayConfig(c.env, origin),
    fetchOnlineMap(c.env, user.id, origin),
  ]);
  const live = onlineRes.map.get(row.id);

  const exp = Math.floor(Date.now() / 1000) + 600;
  const token = await signRelayTicket(
    {
      kind: 'ssh_tcp',
      device_id: row.id,
      user_id: user.id,
      port,
      exp,
    },
    active.relaySecret
  );

  const useEdgeDo = Boolean(live?.via_edge_do) || active.isFallbackDO;
  const wsBase = useEdgeDo
    ? `${origin.replace(/^http/, 'ws')}/api/edge-ws/ssh-tcp`
    : `${active.wsUrl}/ws/ssh-tcp`;
  const wsUrl = `${wsBase}?token=${encodeURIComponent(token)}&port=${port}`;

  const vncSessionId = 'vnc_' + randomHex(8);
  const iceServers = await buildICEServers(user.id, active.turnHost, active.turnPort, active.turnSecret, 24 * 3600);
  const vncRtcToken = await signRelayTicket(
    {
      kind: 'client',
      session_id: vncSessionId,
      device_id: row.id,
      user_id: user.id,
      mode: 'vnc_p2p',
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
      .bind('aud_' + randomHex(6), user.id, row.id, 'connect', 'vnc', ip, Date.now())
      .run();
  } catch {}

  c.executionCtx.waitUntil(
    dispatchUserWebhook(c.env, user.id, 'connect', {
      device_id: row.id,
      device_name: row.name,
      mode: `native-vnc:${port}`,
      client_ip: ip,
      user: user.username,
    })
  );

  return c.json({
    ws_url: wsUrl,
    port,
    via_edge_do: useEdgeDo,
    rtc: {
      session_id: vncSessionId,
      relay_ws_url: useEdgeDo ? getEmergencyDOClientWsUrl(origin) : active.wsUrl,
      token: vncRtcToken,
      ice_servers: iceServers,
    },
    device: {
      id: row.id,
      name: row.name,
      slug: row.slug || '',
      os: row.os,
      arch: row.arch,
      hostname: row.hostname,
    },
  });
});

// 10b-2. Create a 1-click Native Windows RDP (mstsc) ticket + cfremote:// URI handler link
devicesRouter.post('/:id/rdp-ticket', requireAuth, async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const port = Math.min(65535, Math.max(1, parseInt(String(body.port || 3389), 10) || 3389));

  const row = await c.env.DB.prepare('SELECT * FROM devices WHERE id = ? AND user_id = ?')
    .bind(id, user.id)
    .first<DeviceRow>();
  if (!row) return c.json({ error: '设备不存在或无权限' }, 404);

  const origin = new URL(c.req.url).origin;
  const rootDomain = c.env.ROOT_DOMAIN || 'b1uegrey.xyz';
  const [active, onlineRes] = await Promise.all([
    getActiveRelayConfig(c.env, origin),
    fetchOnlineMap(c.env, user.id, origin),
  ]);
  const live = onlineRes.map.get(row.id);

  // 30-minute ticket so mstsc reconnects smoothly
  const exp = Math.floor(Date.now() / 1000) + 1800;
  const token = await signRelayTicket(
    {
      kind: 'ssh_tcp',
      device_id: row.id,
      user_id: user.id,
      port,
      exp,
    },
    active.relaySecret
  );

  const useEdgeDo = Boolean(live?.via_edge_do) || active.isFallbackDO;
  const wsBase = useEdgeDo
    ? `${origin.replace(/^http/, 'ws')}/api/edge-ws/ssh-tcp`
    : `${active.wsUrl}/ws/ssh-tcp`;
  const wsUrl = `${wsBase}?token=${encodeURIComponent(token)}&port=${port}`;
  const directWsUrl =
    !useEdgeDo && active.directWsUrl
      ? `${active.directWsUrl}/ws/ssh-tcp?token=${encodeURIComponent(token)}&port=${port}`
      : '';
  const directTlsWsUrl =
    !useEdgeDo && active.directTlsWsUrl
      ? `${active.directTlsWsUrl}/ws/ssh-tcp?token=${encodeURIComponent(token)}&port=${port}`
      : '';

  const p2pSessionId = 'p2p_' + randomHex(6);
  const p2pToken = await signRelayTicket(
    {
      kind: 'client',
      session_id: p2pSessionId,
      device_id: row.id,
      user_id: user.id,
      mode: 'tcp_p2p',
      exp,
    },
    active.relaySecret
  );

  let lanIps: string[] = [];
  try {
    lanIps = JSON.parse(row.lan_ips_json || '[]');
  } catch {}
  if (live?.sysinfo?.lan_ips?.length) lanIps = live.sysinfo.lan_ips;
  const ipLocal = live?.sysinfo?.ip_local || row.ip_local || '';
  if (ipLocal && !lanIps.includes(ipLocal)) lanIps.unshift(ipLocal);
  const lanPort = live?.sysinfo?.lan_port || row.lan_port || 18799;

  const qs = new URLSearchParams({
    ws: wsUrl,
    direct_ws: directWsUrl,
    direct_tls_ws: directTlsWsUrl,
    tls_pin: !useEdgeDo ? active.directTlsPin : '',
    p2p_token: p2pToken,
    p2p_direct_ws: !useEdgeDo ? active.directWsUrl : '',
    p2p_direct_tls_ws: !useEdgeDo ? active.directTlsWsUrl : '',
    p2p_ws: useEdgeDo ? getEmergencyDOClientWsUrl(origin) : active.wsUrl,
    device_id: row.id,
    lan_ips: lanIps.join(','),
    lan_port: String(lanPort),
    port: String(port),
  });
  const cfremoteUri = `cfremote://rdp?${qs.toString()}`;
  const domain = row.slug ? `r-${row.slug}.${rootDomain}` : row.id;

  const ip = c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || '';
  try {
    await c.env.DB.prepare(
      'INSERT INTO audit_logs (id, user_id, device_id, action, mode, client_ip, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
      .bind('aud_' + randomHex(6), user.id, row.id, 'connect', 'rdp', ip, Date.now())
      .run();
  } catch {}

  return c.json({
    ws_url: wsUrl,
    cfremote_uri: cfremoteUri,
    port,
    lan_ip: ipLocal,
    lan_ips: lanIps,
    domain,
    tcp_proxy_cmd: `remote-agent tcp-proxy ${domain} ${port} -L 13389`,
    via_edge_do: useEdgeDo,
    device: {
      id: row.id,
      name: row.name,
      slug: row.slug || '',
      os: row.os,
      arch: row.arch,
      hostname: row.hostname,
    },
  });
});

// 10b-3. Create a Browser Web RDP (Guacamole FreeRDP2 over 23ms WebRTC UDP / WSS fallback) ticket
devicesRouter.post('/:id/web-rdp-ticket', requireAuth, async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const port = Math.min(65535, Math.max(1, parseInt(String(body.port || 3389), 10) || 3389));

  const row = await c.env.DB.prepare('SELECT * FROM devices WHERE id = ? AND user_id = ?')
    .bind(id, user.id)
    .first<DeviceRow>();
  if (!row) return c.json({ error: '设备不存在或无权限' }, 404);

  const origin = new URL(c.req.url).origin;
  const active = await getActiveRelayConfig(c.env, origin);
  if (active.isFallbackDO) {
    return c.json({ error: '当前处于无 ECS 应急模式，网页 RDP 需要中继节点上的 guacd 引擎' }, 400);
  }

  const exp = Math.floor(Date.now() / 1000) + 1800;
  const token = await signRelayTicket(
    {
      kind: 'web_rdp',
      device_id: row.id,
      user_id: user.id,
      port,
      exp,
    },
    active.relaySecret
  );

  const wsUrl = `${active.wsUrl}/ws/web-rdp?token=${encodeURIComponent(token)}`;
  const iceServers = await buildICEServers(user.id, active.turnHost, active.turnPort, active.turnSecret, 24 * 3600);

  const ip = c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || '';
  try {
    await c.env.DB.prepare(
      'INSERT INTO audit_logs (id, user_id, device_id, action, mode, client_ip, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
      .bind('aud_' + randomHex(6), user.id, row.id, 'connect', 'web-rdp', ip, Date.now())
      .run();
  } catch {}

  return c.json({
    ws_url: wsUrl,
    offer_url: `/api/devices/${row.id}/web-rdp-offer`,
    port,
    ice_servers: iceServers,
    device: {
      id: row.id,
      name: row.name,
      slug: row.slug || '',
      os: row.os,
      arch: row.arch,
      hostname: row.hostname,
    },
  });
});

// 10b-4. Exchange WebRTC SDP Offer with ECS remote-relay for 23ms direct UDP Web RDP
devicesRouter.post('/:id/web-rdp-offer', requireAuth, async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => null);
  if (!body || !body.offer) {
    return c.json({ error: '缺少 WebRTC Offer' }, 400);
  }

  const row = await c.env.DB.prepare('SELECT id FROM devices WHERE id = ? AND user_id = ?')
    .bind(id, user.id)
    .first<{ id: string }>();
  if (!row) return c.json({ error: '设备不存在或无权限' }, 404);

  const origin = new URL(c.req.url).origin;
  const active = await getActiveRelayConfig(c.env, origin);
  if (active.isFallbackDO) {
    return c.json({ error: '当前处于无 ECS 应急模式' }, 400);
  }

  const rdpPort = Math.min(65535, Math.max(1, parseInt(String(body.port || 3389), 10) || 3389));
  try {
    const res = await fetch(`${active.httpUrl}/internal/web-rdp/offer`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Relay-Secret': active.relaySecret,
      },
      body: JSON.stringify({
        offer: body.offer,
        device_id: row.id,
        rdp_port: rdpPort,
        username: String(body.username || ''),
        password: String(body.password || ''),
        domain: String(body.domain || ''),
        width: Number(body.width || 1440),
        height: Number(body.height || 900),
        dpi: Number(body.dpi || 96),
        security: String(body.security || 'any'),
        color_depth: Number(body.color_depth || 24),
        enable_audio: body.enable_audio !== false,
      }),
    });
    const data: any = await res.json().catch(() => ({ error: `ECS 返回异常 (${res.status})` }));
    if (!res.ok) return c.json(data, res.status as any);
    return c.json(data);
  } catch (e: any) {
    return c.json({ error: e.message || '连接 ECS Web RDP 网关失败' }, 502);
  }
});

// 10c. Encrypted per-device VNC, SSH & RDP credentials stored in user's Cloudflare D1 database (AES-256-GCM)
devicesRouter.get('/:id/credentials', requireAuth, async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const row = await c.env.DB.prepare('SELECT id, vnc_creds_enc, ssh_creds_enc, rdp_creds_enc FROM devices WHERE id = ? AND user_id = ?')
    .bind(id, user.id)
    .first<{ id: string; vnc_creds_enc?: string; ssh_creds_enc?: string; rdp_creds_enc?: string }>();
  if (!row) return c.json({ error: '设备不存在或无权限' }, 404);

  const jwtSecret = resolveJwtSecret(c);
  if (!jwtSecret) return c.json({ error: '服务端未配置 JWT_SECRET' }, 500);
  const vaultSecret = c.env.VAULT_SECRET || jwtSecret;
  const [vnc, ssh, rdp] = await Promise.all([
    decryptVaultJson<{ username?: string; password?: string }>(row.vnc_creds_enc, vaultSecret, jwtSecret),
    decryptVaultJson<{ username?: string; password?: string; private_key?: string; port?: number }>(row.ssh_creds_enc, vaultSecret, jwtSecret),
    decryptVaultJson<{ username?: string; password?: string; domain?: string; security?: string }>(row.rdp_creds_enc, vaultSecret, jwtSecret),
  ]);
  return c.json({ vnc, ssh, rdp });
});

devicesRouter.put('/:id/credentials', requireAuth, async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const row = await c.env.DB.prepare('SELECT id FROM devices WHERE id = ? AND user_id = ?')
    .bind(id, user.id)
    .first<{ id: string }>();
  if (!row) return c.json({ error: '设备不存在或无权限' }, 404);

  const jwtSecret = resolveJwtSecret(c);
  if (!jwtSecret) return c.json({ error: '服务端未配置 JWT_SECRET' }, 500);
  const vaultSecret = c.env.VAULT_SECRET || jwtSecret;
  const now = Date.now();
  if (body.vnc !== undefined) {
    const enc = body.vnc ? await encryptVaultJson(body.vnc, vaultSecret) : '';
    await c.env.DB.prepare('UPDATE devices SET vnc_creds_enc = ?, updated_at = ? WHERE id = ? AND user_id = ?')
      .bind(enc, now, id, user.id)
      .run();
  }
  if (body.ssh !== undefined) {
    const enc = body.ssh ? await encryptVaultJson(body.ssh, vaultSecret) : '';
    await c.env.DB.prepare('UPDATE devices SET ssh_creds_enc = ?, updated_at = ? WHERE id = ? AND user_id = ?')
      .bind(enc, now, id, user.id)
      .run();
  }
  if (body.rdp !== undefined) {
    const enc = body.rdp ? await encryptVaultJson(body.rdp, vaultSecret) : '';
    await c.env.DB.prepare('UPDATE devices SET rdp_creds_enc = ?, updated_at = ? WHERE id = ? AND user_id = ?')
      .bind(enc, now, id, user.id)
      .run();
  }
  return c.json({ ok: true });
});

devicesRouter.delete('/:id/credentials', requireAuth, async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const kind = (c.req.query('kind') || 'all').toLowerCase();
  const now = Date.now();
  if (kind === 'vnc') {
    await c.env.DB.prepare("UPDATE devices SET vnc_creds_enc = '', updated_at = ? WHERE id = ? AND user_id = ?")
      .bind(now, id, user.id)
      .run();
  } else if (kind === 'ssh') {
    await c.env.DB.prepare("UPDATE devices SET ssh_creds_enc = '', updated_at = ? WHERE id = ? AND user_id = ?")
      .bind(now, id, user.id)
      .run();
  } else if (kind === 'rdp') {
    await c.env.DB.prepare("UPDATE devices SET rdp_creds_enc = '', updated_at = ? WHERE id = ? AND user_id = ?")
      .bind(now, id, user.id)
      .run();
  } else {
    await c.env.DB.prepare("UPDATE devices SET vnc_creds_enc = '', ssh_creds_enc = '', rdp_creds_enc = '', updated_at = ? WHERE id = ? AND user_id = ?")
      .bind(now, id, user.id)
      .run();
  }
  return c.json({ ok: true });
});

let cachedLatestTag = '';
let cachedLatestAt = 0;

async function resolveLatestReleaseVersion(env: Env): Promise<string> {
  if (cachedLatestTag && Date.now() - cachedLatestAt < 120_000) {
    return cachedLatestTag;
  }
  const repo = env.GITHUB_REPO || 'zhzack/cf-remote';
  try {
    const resp = await fetch(`https://github.com/${repo}/releases/latest`, {
      headers: { 'User-Agent': 'cf-remote-worker/0.3' },
      redirect: 'manual',
    });
    const loc = resp.headers.get('location') || '';
    const m = loc.match(/\/releases\/tag\/([^/?#]+)/);
    if (m && m[1]) {
      cachedLatestTag = m[1].replace(/^v/i, '');
      cachedLatestAt = Date.now();
      return cachedLatestTag;
    }
  } catch {}
  return cachedLatestTag || '0.3.0';
}

// 10d. Latest agent release version (public for agents' auto-OTA check & Web UI version badge)
devicesRouter.get('/latest-version', async (c) => {
  const version = await resolveLatestReleaseVersion(c.env);
  return c.json({ version, tag: `v${version}` });
});

// 10e. Push OTA update to a single device or all online devices owned by current user
devicesRouter.post('/push-update', requireAuth, async (c) => {
  const user = c.get('user');
  const body = await c.req.json().catch(() => ({}));
  const deviceIds: string[] = Array.isArray(body.device_ids)
    ? body.device_ids.map(String)
    : body.device_id
    ? [String(body.device_id)]
    : [];

  const origin = new URL(c.req.url).origin;
  const [active, latestVer] = await Promise.all([
    getActiveRelayConfig(c.env, origin),
    resolveLatestReleaseVersion(c.env),
  ]);
  const targetVersion = String(body.target_version || latestVer || '').replace(/^v/i, '');
  const wantTag = targetVersion ? `v${targetVersion}` : 'latest';
  const directDLUrl = active.directHttpUrl ? `${active.directHttpUrl}/dl` : '';

  const pushed: string[] = [];
  let syncedEcs = false;
  let cachedTag = '';

  if (!active.isFallbackDO) {
    // 1. Ensure active ECS download cache matches targetVersion (auto-sync via CF Edge proxy if stale!)
    try {
      const hRes = await fetch(`${active.httpUrl}/health`);
      if (hRes.ok) {
        const h: any = await hRes.json().catch(() => ({}));
        cachedTag = String(h?.cached_tag || '');
      }
      if (targetVersion && cachedTag.replace(/^v/i, '') !== targetVersion) {
        const syncRes = await fetch(`${active.httpUrl}/internal/sync-release`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Relay-Secret': active.relaySecret,
          },
          body: JSON.stringify({ tag: wantTag, control_url: origin }),
        });
        if (syncRes.ok) {
          const sData: any = await syncRes.json().catch(() => ({}));
          if (sData?.ok && sData?.result?.tag) {
            syncedEcs = true;
            cachedTag = sData.result.tag;
          }
        }
      }
    } catch {}

    // 2. Push OTA command with domestic direct ECS download URL (~5 MB/s, ~2.5s download)
    try {
      const res = await fetch(`${active.httpUrl}/internal/push-update`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Relay-Secret': active.relaySecret,
        },
        body: JSON.stringify({
          device_ids: deviceIds,
          owner_id: user.id,
          target_version: targetVersion,
          control_url: origin,
          direct_dl_url: directDLUrl,
          force: Boolean(body.force),
        }),
      });
      if (res.ok) {
        const data: any = await res.json().catch(() => ({}));
        if (Array.isArray(data.pushed)) pushed.push(...data.pushed);
      }
    } catch {}
  }

  return c.json({
    ok: true,
    target_version: targetVersion,
    synced_ecs: syncedEcs,
    cached_tag: cachedTag,
    pushed,
    count: pushed.length,
  });
});

// 11. Audit logs
devicesRouter.get('/audit', requireAuth, async (c) => {
  const user = c.get('user');
  const res = await c.env.DB.prepare(
    `SELECT a.*, d.name as device_name
     FROM audit_logs a
     LEFT JOIN devices d ON a.device_id = d.id
     WHERE a.user_id = ?
     ORDER BY a.created_at DESC
     LIMIT 30`
  )
    .bind(user.id)
    .all();
  return c.json({ logs: res.results || [] });
});

// 12. Get full single device details (must be registered after static GET routes like /audit, /latest-version, /resolve-ssh)
devicesRouter.get('/:id', requireAuth, async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const origin = new URL(c.req.url).origin;
  const rootDomain = c.env.ROOT_DOMAIN || 'b1uegrey.xyz';
  const clientIp = c.req.header('cf-connecting-ip') || '';

  const row = await c.env.DB.prepare('SELECT * FROM devices WHERE id = ? AND user_id = ?')
    .bind(id, user.id)
    .first<DeviceRow>();
  if (!row) return c.json({ error: '设备不存在或无权限' }, 404);

  const [onlineRes, svcRow] = await Promise.all([
    fetchOnlineMap(c.env, user.id, origin),
    c.env.DB.prepare('SELECT COUNT(*) as cnt FROM device_services WHERE user_id = ? AND device_id = ? AND enabled = 1')
      .bind(user.id, row.id)
      .first<{ cnt: number }>(),
  ]);

  let slug = row.slug;
  if (!slug) {
    slug = await allocateUniqueSlug(c.env.DB, row.name || row.hostname || row.id);
    try {
      await c.env.DB.prepare('UPDATE devices SET slug = ? WHERE id = ?').bind(slug, row.id).run();
    } catch {}
  }

  const live = onlineRes.map.get(row.id);
  let screens = [];
  try {
    screens = JSON.parse(row.screens_json || '[]');
  } catch {}
  if (live?.sysinfo?.screens) screens = live.sysinfo.screens;

  let lanIps: string[] = [];
  try {
    lanIps = JSON.parse(row.lan_ips_json || '[]');
  } catch {}
  if (live?.sysinfo?.lan_ips?.length) lanIps = live.sysinfo.lan_ips;

  let macAddresses: string[] = [];
  try {
    macAddresses = JSON.parse(row.mac_addresses_json || '[]');
  } catch {}
  if (live?.sysinfo?.mac_addresses?.length) {
    macAddresses = live.sysinfo.mac_addresses;
    const liveMacJson = JSON.stringify(macAddresses);
    if (liveMacJson !== (row.mac_addresses_json || '[]')) {
      c.executionCtx.waitUntil(
        c.env.DB.prepare('UPDATE devices SET mac_addresses_json = ? WHERE id = ?')
          .bind(liveMacJson, row.id)
          .run()
          .catch(() => {})
      );
    }
  }

  const publicIp = live?.remote_addr || row.public_ip || '';
  const localIp = live?.sysinfo?.ip_local || row.ip_local || '';
  const sameLanHint = samePublicNetwork(clientIp, publicIp);
  const hardware = parseHardwareInfo(live?.sysinfo?.hardware, row.hardware_json);

  return c.json({
    device: {
      id: row.id,
      name: row.name,
      slug,
      domain: `r-${slug}.${rootDomain}`,
      group_name: row.group_name || '默认分组',
      remark: row.remark || '',
      os: live?.sysinfo?.os || row.os,
      arch: live?.sysinfo?.arch || row.arch,
      hostname: live?.sysinfo?.hostname || row.hostname,
      ip_local: localIp,
      lan_ips: lanIps,
      mac_addresses: macAddresses,
      lan_port: live?.sysinfo?.lan_port || row.lan_port || 0,
      ssh_port: live?.sysinfo?.ssh_port || row.ssh_port || 22,
      ip_public: publicIp,
      same_lan_hint: sameLanHint,
      has_display: live?.sysinfo?.has_display !== undefined ? live.sysinfo.has_display : row.has_display === 1,
      has_vnc: live?.sysinfo?.has_vnc !== undefined ? live.sysinfo.has_vnc : row.has_vnc === 1,
      has_rdp: live?.sysinfo?.has_rdp !== undefined ? live.sysinfo.has_rdp : row.has_rdp === 1,
      has_saved_vnc_creds: Boolean(row.vnc_creds_enc),
      has_saved_ssh_creds: Boolean(row.ssh_creds_enc),
      has_saved_rdp_creds: Boolean(row.rdp_creds_enc),
      has_ffmpeg: live?.sysinfo?.has_ffmpeg !== undefined ? live.sysinfo.has_ffmpeg : row.has_ffmpeg === 1,
      screens,
      hardware,
      cpu_cores: live?.sysinfo?.cpu_cores || hardware?.cpu_cores || 0,
      agent_version: live?.sysinfo?.agent_version || row.agent_version,
      service_count: svcRow?.cnt || 0,
      online: Boolean(live),
      via_edge_do: Boolean(live?.via_edge_do),
      connected_at: live?.connected_at || 0,
      last_seen_at: live?.last_seen || row.last_seen_at,
      created_at: row.created_at,
      updated_at: row.updated_at,
    },
  });
});
