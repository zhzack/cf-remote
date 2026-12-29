import { Hono, Context } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { Env, UserSession, DeviceRow, DeviceServiceRow } from '../types';
import { requireAuth, extractCandidateTokens, resolveJwtSecret } from '../auth';
import { verify } from 'hono/jwt';
import { bytesToBase64, randomHex, signServiceCookie, timingSafeEqualStr, verifyServiceCookie } from '../crypto';
import { getActiveRelayConfig, slugifyName } from '../relayResolver';

export const servicesRouter = new Hono<{ Bindings: Env; Variables: { user: UserSession; token: string } }>();

const MAX_PROXY_BODY_BYTES = 8 * 1024 * 1024; // 8 MB cap for proxied request & response bodies

function escapeHtml(input: string | null | undefined): string {
  return String(input || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJsonForScript(val: unknown): string {
  return JSON.stringify(val)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');
}

function stripSensitiveCookies(cookieHeader: string): string {
  return cookieHeader
    .split(';')
    .map((part) => part.trim())
    .filter((part) => {
      if (!part) return false;
      const eq = part.indexOf('=');
      const name = (eq >= 0 ? part.slice(0, eq) : part).trim();
      return name !== 'auth_token' && !name.startsWith('rc_svc_pwd_');
    })
    .join('; ');
}

function deriveLanUrl(targetUrl: string, lanIp: string): string {
  if (!lanIp) return '';
  try {
    const u = new URL(targetUrl);
    if (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '0.0.0.0') {
      u.hostname = lanIp;
      return u.toString().replace(/\/+$/, '');
    }
    return targetUrl.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

servicesRouter.get('/', requireAuth, async (c) => {
  const user = c.get('user');
  const rootDomain = c.env.ROOT_DOMAIN || 'b1uegrey.xyz';
  const rows = await c.env.DB.prepare(
    `SELECT s.*, d.name as device_name, d.ip_local as device_lan_ip, d.public_ip as device_public_ip, d.lan_port as device_lan_port
     FROM device_services s
     LEFT JOIN devices d ON s.device_id = d.id
     WHERE s.user_id = ?
     ORDER BY s.created_at DESC`
  )
    .bind(user.id)
    .all<any>();

  const clientIp = c.req.header('cf-connecting-ip') || '';
  const services = (rows.results || []).map((r) => {
    const effectiveLan = r.lan_url || deriveLanUrl(r.target_url, r.device_lan_ip || '');
    const samePublicIp = Boolean(clientIp && r.device_public_ip && clientIp === r.device_public_ip);
    return {
      id: r.id,
      device_id: r.device_id,
      device_name: r.device_name || r.device_id,
      slug: r.slug,
      domain: `s-${r.slug}.${rootDomain}`,
      url: `https://s-${r.slug}.${rootDomain}`,
      name: r.name,
      target_url: r.target_url,
      lan_url: effectiveLan,
      device_lan_ip: r.device_lan_ip || '',
      device_lan_port: r.device_lan_port || 0,
      same_lan_hint: samePublicIp && Boolean(effectiveLan),
      auth_mode: r.auth_mode || 'sso',
      has_password: Boolean(r.access_password),
      lan_redirect: r.lan_redirect === 1,
      enabled: r.enabled === 1,
      created_at: r.created_at,
    };
  });

  return c.json({ services });
});

servicesRouter.post('/', requireAuth, async (c) => {
  const user = c.get('user');
  const body = await c.req.json().catch(() => null);
  if (!body || !body.device_id || !body.slug || !body.target_url) {
    return c.json({ error: '缺少必要参数: device_id, slug, target_url' }, 400);
  }

  const dev = await c.env.DB.prepare('SELECT id FROM devices WHERE id = ? AND user_id = ?')
    .bind(body.device_id, user.id)
    .first();
  if (!dev) return c.json({ error: '设备不存在或无权限' }, 404);

  const slug = slugifyName(String(body.slug).replace(/^s-/, ''), '');
  if (!slug) return c.json({ error: '子域名前缀仅支持小写字母、数字和连字符' }, 400);

  let targetUrl = String(body.target_url).trim();
  if (!/^https?:\/\//i.test(targetUrl)) {
    targetUrl = 'http://' + targetUrl;
  }

  const authMode = ['sso', 'password', 'public'].includes(body.auth_mode) ? body.auth_mode : 'sso';
  const accessPassword = String(body.access_password || '').trim();
  if (authMode === 'password' && !accessPassword) {
    return c.json({ error: '密码保护模式下必须设置非空访问密码' }, 400);
  }

  const id = 'svc_' + randomHex(6);
  const now = Date.now();
  try {
    await c.env.DB.prepare(
      `INSERT INTO device_services
       (id, user_id, device_id, slug, name, target_url, lan_url, auth_mode, access_password, lan_redirect, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
    )
      .bind(
        id,
        user.id,
        body.device_id,
        slug,
        String(body.name || slug).trim().slice(0, 64),
        targetUrl,
        String(body.lan_url || '').trim(),
        authMode,
        accessPassword,
        body.lan_redirect === false ? 0 : 1,
        now,
        now
      )
      .run();
  } catch (e: any) {
    if (String(e.message).includes('UNIQUE')) {
      return c.json({ error: `子域名 s-${slug} 已被占用，请换一个前缀` }, 409);
    }
    throw e;
  }

  const rootDomain = c.env.ROOT_DOMAIN || 'b1uegrey.xyz';
  return c.json({ id, slug, url: `https://s-${slug}.${rootDomain}` });
});

servicesRouter.patch('/:id', requireAuth, async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));

  const row = await c.env.DB.prepare('SELECT id, auth_mode, access_password FROM device_services WHERE id = ? AND user_id = ?')
    .bind(id, user.id)
    .first<{ id: string; auth_mode: string; access_password: string }>();
  if (!row) return c.json({ error: '服务不存在' }, 404);

  const nextAuthMode =
    body.auth_mode !== undefined && ['sso', 'password', 'public'].includes(body.auth_mode)
      ? body.auth_mode
      : row.auth_mode;
  const nextPassword =
    body.access_password !== undefined ? String(body.access_password).trim() : row.access_password;
  if (nextAuthMode === 'password' && !nextPassword) {
    return c.json({ error: '密码保护模式下访问密码不能为空' }, 400);
  }

  const updates: string[] = [];
  const params: any[] = [];
  if (body.name !== undefined) {
    updates.push('name = ?');
    params.push(String(body.name).trim());
  }
  if (body.target_url !== undefined) {
    let t = String(body.target_url).trim();
    if (!/^https?:\/\//i.test(t)) t = 'http://' + t;
    updates.push('target_url = ?');
    params.push(t);
  }
  if (body.lan_url !== undefined) {
    updates.push('lan_url = ?');
    params.push(String(body.lan_url).trim());
  }
  if (body.auth_mode !== undefined && ['sso', 'password', 'public'].includes(body.auth_mode)) {
    updates.push('auth_mode = ?');
    params.push(body.auth_mode);
  }
  if (body.access_password !== undefined) {
    updates.push('access_password = ?');
    params.push(nextPassword);
  }
  if (body.lan_redirect !== undefined) {
    updates.push('lan_redirect = ?');
    params.push(body.lan_redirect ? 1 : 0);
  }
  if (body.enabled !== undefined) {
    updates.push('enabled = ?');
    params.push(body.enabled ? 1 : 0);
  }
  if (updates.length > 0) {
    updates.push('updated_at = ?');
    params.push(Date.now(), id, user.id);
    await c.env.DB.prepare(`UPDATE device_services SET ${updates.join(', ')} WHERE id = ? AND user_id = ?`)
      .bind(...params)
      .run();
  }
  return c.json({ success: true });
});

servicesRouter.delete('/:id', requireAuth, async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  await c.env.DB.prepare('DELETE FROM device_services WHERE id = ? AND user_id = ?').bind(id, user.id).run();
  return c.json({ success: true });
});

// Subdomain handler for https://s-<slug>.b1uegrey.xyz/*
export async function handleSubdomainServiceProxy(c: Context<any, any, any>, slug: string): Promise<Response> {
  const env = c.env as Env;
  const svc = await env.DB.prepare('SELECT * FROM device_services WHERE slug = ? AND enabled = 1')
    .bind(slug)
    .first<DeviceServiceRow>();
  if (!svc) {
    return c.text(`Service s-${slug} not found or disabled.`, 404);
  }

  const dev = await env.DB.prepare('SELECT * FROM devices WHERE id = ?').bind(svc.device_id).first<DeviceRow>();
  if (!dev) {
    return c.text('Backing device not found.', 404);
  }

  const url = new URL(c.req.url);
  const safeSvcName = escapeHtml(svc.name);

  // 1. Auth gate
  if (svc.auth_mode === 'sso') {
    const jwtSecret = resolveJwtSecret(c);
    if (!jwtSecret) {
      return c.text('Server JWT_SECRET not configured.', 500);
    }
    const tokens = extractCandidateTokens(c);
    let authed = false;
    let sawValidJwt = false;
    for (const tk of tokens) {
      try {
        const p: any = await verify(tk, jwtSecret, 'HS256');
        if (p && p.sub) {
          sawValidJwt = true;
          const appAllowed = !Array.isArray(p.apps) || p.apps.includes('*') || p.apps.includes('remote');
          if (p.sub === svc.user_id && p.status !== 'disabled' && appAllowed) {
            authed = true;
            break;
          }
        }
      } catch {}
    }
    if (!authed) {
      if (sawValidJwt) {
        return c.text('Forbidden: insufficient permission to access this service.', 403);
      }
      const authUrl = c.env.AUTH_URL || 'https://auth.b1uegrey.xyz';
      return c.redirect(`${authUrl}?redirect=${encodeURIComponent(c.req.url)}`, 302);
    }
  } else if (svc.auth_mode === 'password') {
    if (!svc.access_password) {
      return c.text('Forbidden: service password is not configured.', 403);
    }
    const jwtSecret = resolveJwtSecret(c);
    if (!jwtSecret) {
      return c.text('Server JWT_SECRET not configured.', 500);
    }
    const cookieKey = `rc_svc_pwd_${svc.slug}`;
    if (c.req.method === 'POST' && url.pathname === '/__rc_unlock') {
      const form = await c.req.parseBody();
      const submitted = String(form.password || '');
      if (await timingSafeEqualStr(submitted, svc.access_password)) {
        const signedVal = await signServiceCookie(svc.id, svc.access_password, jwtSecret);
        setCookie(c, cookieKey, signedVal, {
          httpOnly: true,
          secure: true,
          sameSite: 'Lax',
          path: '/',
          maxAge: 86400 * 7,
        });
        return c.redirect('/', 302);
      }
    }
    const cookieOk = await verifyServiceCookie(getCookie(c, cookieKey), svc.id, svc.access_password, jwtSecret);
    if (!cookieOk) {
      return c.html(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safeSvcName} · 访问验证</title></head><body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#090d16;color:#e2e8f0;font-family:system-ui"><form method="POST" action="/__rc_unlock" style="background:#0f1624;border:1px solid #1e293b;padding:28px;border-radius:16px;width:320px"><h3 style="margin:0 0 8px">🔒 ${safeSvcName}</h3><p style="margin:0 0 16px;font-size:12px;color:#94a3b8">请输入访问密码以进入内网服务</p><input type="password" name="password" autofocus required placeholder="访问密码" style="width:100%;box-sizing:border-box;padding:10px 12px;border-radius:10px;border:1px solid #334155;background:#020617;color:#fff;margin-bottom:12px"><button type="submit" style="width:100%;padding:10px;border:0;border-radius:10px;background:#0284c7;color:#fff;font-weight:600;cursor:pointer">解锁进入</button></form></body></html>`, 401);
    }
  }

  // 2. Smart Same-LAN Direct Acceleration (via local loopback /_rc_lan_probe to avoid HTTPS Mixed-Content blocking!)
  const clientIp = c.req.header('cf-connecting-ip') || '';
  const accept = c.req.header('accept') || '';
  const via = url.searchParams.get('via');
  const lanUrl = svc.lan_url || deriveLanUrl(svc.target_url, dev.ip_local || '');
  if (
    svc.lan_redirect === 1 &&
    via !== 'cloud' &&
    c.req.method === 'GET' &&
    accept.includes('text/html') &&
    lanUrl &&
    dev.lan_port > 0 &&
    clientIp &&
    dev.public_ip &&
    clientIp === dev.public_ip
  ) {
    let lanIps: string[] = [];
    try {
      lanIps = JSON.parse(dev.lan_ips_json || '[]');
    } catch {}
    if (lanIps.length === 0 && dev.ip_local) lanIps = [dev.ip_local];
    const cloudUrl = new URL(c.req.url);
    cloudUrl.searchParams.set('via', 'cloud');
    const pathAndQuery = url.pathname + url.search;

    return c.html(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>正在检测局域网直连 · ${safeSvcName}</title></head><body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#090d16;color:#e2e8f0;font-family:system-ui"><div style="text-align:center"><div style="font-size:15px;font-weight:600">⚡ 检测到与目标设备公网一致，正在验证局域网高速直连...</div><div style="font-size:12px;color:#94a3b8;margin-top:8px">若 400ms 内未命中将自动走云端安全隧道</div></div><script>(async()=>{const ips=${safeJsonForScript(lanIps)};const port=${safeJsonForScript(dev.lan_port)};const devId=${safeJsonForScript(dev.id)};const baseLan=${safeJsonForScript(lanUrl)};const hasCustomLan=${safeJsonForScript(Boolean(svc.lan_url))};const suffix=${safeJsonForScript(pathAndQuery)};const cloud=${safeJsonForScript(cloudUrl.toString())};const targets=ips.map((ip)=>ip+':'+port).join(',');const ctrl=new AbortController();const t=setTimeout(()=>ctrl.abort(),400);let okIp=null;try{const r=await fetch('http://127.0.0.1:18799/_rc_lan_probe?targets='+encodeURIComponent(targets),{signal:ctrl.signal});clearTimeout(t);const j=await r.json();if(j&&j.ok&&j.reachable&&j.reachable[devId]&&j.reachable[devId].ip){okIp=j.reachable[devId].ip;}}catch{clearTimeout(t);}if(okIp){let dest=baseLan;try{const u=new URL(baseLan);if(!hasCustomLan||u.hostname==='127.0.0.1'||u.hostname==='localhost')u.hostname=okIp;dest=u.origin+suffix;}catch{}location.replace(dest);}else{location.replace(cloud);}})();</script></body></html>`);
  }

  // 3. Cloud Reverse Proxy via active ECS Relay (or EdgeRelay DO fallback)
  const reqHeaders: Record<string, string> = {};
  c.req.raw.headers.forEach((v, k) => {
    if (k.toLowerCase() === 'cookie') {
      const cleaned = stripSensitiveCookies(v);
      if (cleaned) reqHeaders[k] = cleaned;
      return;
    }
    reqHeaders[k] = v;
  });

  let bodyB64 = '';
  if (!['GET', 'HEAD'].includes(c.req.method)) {
    const contentLength = parseInt(c.req.header('content-length') || '0', 10);
    if (contentLength > MAX_PROXY_BODY_BYTES) {
      return c.text('Payload Too Large: request body exceeds 8 MB limit.', 413);
    }
    const ab = await c.req.arrayBuffer();
    if (ab.byteLength > MAX_PROXY_BODY_BYTES) {
      return c.text('Payload Too Large: request body exceeds 8 MB limit.', 413);
    }
    if (ab.byteLength > 0) {
      bodyB64 = bytesToBase64(new Uint8Array(ab));
    }
  }

  const proxyPayload = {
    target_url: svc.target_url,
    method: c.req.method,
    path: url.pathname + url.search,
    headers: reqHeaders,
    body_b64: bodyB64,
  };

  const active = await getActiveRelayConfig(c.env, url.origin);
  let proxyResp: any = null;

  if (!active.isFallbackDO) {
    try {
      const r = await fetch(`${active.httpUrl}/internal/proxy-http?device_id=${encodeURIComponent(dev.id)}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Relay-Secret': active.relaySecret,
        },
        body: JSON.stringify(proxyPayload),
      });
      if (r.ok || r.status === 502) {
        proxyResp = await r.json();
      }
    } catch {}
  }

  if (!proxyResp || proxyResp.error === 'device offline') {
    // Try EdgeRelay DO fallback
    try {
      const stub = c.env.EDGE_RELAY.get(c.env.EDGE_RELAY.idFromName('global'));
      const r = await stub.fetch(`https://edge-relay/internal/proxy-http?device_id=${encodeURIComponent(dev.id)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(proxyPayload),
      });
      const doResp: any = await r.json();
      if (!doResp.error || !proxyResp) proxyResp = doResp;
    } catch {}
  }

  if (!proxyResp || proxyResp.error) {
    const safeErr = escapeHtml(proxyResp?.error || '目标设备离线或本地服务未启动');
    const safeTarget = escapeHtml(svc.target_url);
    return c.html(
      `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>服务暂不可达</title></head><body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#090d16;color:#e2e8f0;font-family:system-ui"><div style="max-width:420px;padding:24px;border-radius:16px;border:1px solid #1e293b;background:#0f1624"><h3 style="margin:0 0 8px">⚠️ ${safeSvcName} 暂不可达</h3><p style="font-size:13px;color:#94a3b8;line-height:1.6">原因：${safeErr}<br/>目标地址：<code>${safeTarget}</code></p></div></body></html>`,
      502
    );
  }

  const outHeaders = new Headers();
  if (proxyResp.headers && typeof proxyResp.headers === 'object') {
    for (const [k, v] of Object.entries(proxyResp.headers)) {
      const kl = k.toLowerCase();
      if (kl === 'content-length' || kl === 'transfer-encoding' || kl === 'connection') continue;
      outHeaders.set(k, String(v));
    }
  }

  let outBody: Uint8Array | null = null;
  if (proxyResp.body_b64) {
    const maxB64Len = Math.ceil((MAX_PROXY_BODY_BYTES * 4) / 3) + 4;
    if (String(proxyResp.body_b64).length > maxB64Len) {
      return c.text('Bad Gateway: proxied response body exceeds 8 MB limit.', 502);
    }
    const bin = atob(String(proxyResp.body_b64));
    if (bin.length > MAX_PROXY_BODY_BYTES) {
      return c.text('Bad Gateway: proxied response body exceeds 8 MB limit.', 502);
    }
    outBody = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) outBody[i] = bin.charCodeAt(i);
  }

  return new Response(outBody as any, {
    status: proxyResp.status || 200,
    headers: outHeaders,
  });
}
