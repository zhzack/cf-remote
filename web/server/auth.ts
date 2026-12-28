import { Context, Next } from 'hono';
import { getCookie, deleteCookie } from 'hono/cookie';
import { sign, verify } from 'hono/jwt';
import { Env, UserSession } from './types';

export const DEFAULT_JWT_SECRET = 'dev_only_local_jwt_secret';

export async function createSessionToken(user: UserSession, secret?: string): Promise<string> {
  const payload = {
    sub: user.id,
    username: user.username,
    nickname: user.nickname || '',
    role: user.role || 'user',
    status: user.status || 'active',
    apps: user.allowedApps || ['*'],
    exp: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30,
  };
  return await sign(payload, secret || DEFAULT_JWT_SECRET, 'HS256');
}

export function extractCandidateTokens(c: Context): string[] {
  const candidates: string[] = [];

  const authHeader = c.req.header('Authorization');
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const val = authHeader.substring(7).trim();
    if (val && !candidates.includes(val)) candidates.push(val);
  }

  const qToken = c.req.query('sso_token') || c.req.query('token');
  if (qToken) {
    const val = qToken.trim();
    if (val && !candidates.includes(val)) candidates.push(val);
  }

  const cookieHeader = c.req.header('Cookie') || '';
  if (cookieHeader) {
    for (const part of cookieHeader.split(';')) {
      const eqIdx = part.indexOf('=');
      if (eqIdx !== -1) {
        const key = part.slice(0, eqIdx).trim();
        const value = part.slice(eqIdx + 1).trim();
        if (key === 'auth_token' && value && !candidates.includes(value)) {
          candidates.push(value);
        }
      }
    }
  }

  const honoCookie = getCookie(c, 'auth_token');
  if (honoCookie && !candidates.includes(honoCookie)) {
    candidates.push(honoCookie);
  }

  return candidates;
}

export async function requireAuth(
  c: Context<{ Bindings: Env; Variables: { user: UserSession; token: string } }>,
  next: Next
) {
  const candidates = extractCandidateTokens(c);
  if (candidates.length === 0) {
    return c.json({ error: '未登录，请先前往统一认证中心登录' }, 401);
  }

  const jwtSecret = c.env.JWT_SECRET || DEFAULT_JWT_SECRET;
  let validPayload: any = null;
  let workingToken = '';

  for (const token of candidates) {
    try {
      const payload = await verify(token, jwtSecret, 'HS256');
      if (payload && payload.sub) {
        validPayload = payload;
        workingToken = token;
        break;
      }
    } catch {}
  }

  if (!validPayload) {
    return c.json({ error: '登录凭证已过期或无效，请重新登录' }, 401);
  }

  if (validPayload.status === 'disabled') {
    return c.json({ error: '该账号已被管理员封禁' }, 403);
  }

  if (Array.isArray(validPayload.apps)) {
    const isAllowed = validPayload.apps.includes('*') || validPayload.apps.includes('remote');
    if (!isAllowed) {
      return c.json({ error: '您尚未获得远程控制平台的访问权限，请联系管理员分配' }, 403);
    }
  }

  const cookieHeader = c.req.header('Cookie') || '';
  if (cookieHeader.split('auth_token=').length > 2) {
    deleteCookie(c, 'auth_token', { path: '/' });
  }

  c.set('user', {
    id: validPayload.sub as string,
    username: (validPayload.username as string) || '',
    nickname: (validPayload.nickname as string) || '',
    role: (validPayload.role as string) || 'user',
    status: (validPayload.status as string) || 'active',
    allowedApps: Array.isArray(validPayload.apps) ? (validPayload.apps as string[]) : ['*'],
  });
  c.set('token', workingToken);

  await next();
}
