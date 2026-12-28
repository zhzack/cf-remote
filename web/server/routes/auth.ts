import { Hono } from 'hono';
import { setCookie, deleteCookie } from 'hono/cookie';
import { Env, UserSession } from '../types';
import { createSessionToken, requireAuth, DEFAULT_JWT_SECRET } from '../auth';

export const authRouter = new Hono<{ Bindings: Env; Variables: { user: UserSession; token: string } }>();

authRouter.get('/status', (c) => {
  const host = c.req.header('host') || '';
  const isLocal =
    !c.req.header('cf-ray') ||
    host.includes('localhost') ||
    host.includes('127.0.0.1');

  return c.json({
    isLocal,
    ssoAuthUrl: c.env.AUTH_URL || 'https://auth.b1uegrey.xyz',
  });
});

authRouter.get('/me', requireAuth, (c) => {
  return c.json({
    user: c.get('user'),
    token: c.get('token'),
  });
});

authRouter.post('/logout', (c) => {
  const rootDomain = c.env.ROOT_DOMAIN || 'b1uegrey.xyz';
  deleteCookie(c, 'auth_token', { domain: '.' + rootDomain, path: '/' });
  deleteCookie(c, 'auth_token', { path: '/' });
  return c.json({ success: true });
});

authRouter.post('/login', async (c) => {
  const host = c.req.header('host') || '';
  const isLocal =
    !c.req.header('cf-ray') ||
    c.req.header('cf-connecting-ip') === '127.0.0.1' ||
    host.includes('localhost') ||
    host.includes('127.0.0.1');

  if (!isLocal) {
    return c.json({ error: '请前往统一认证中心登录: https://auth.b1uegrey.xyz' }, 400);
  }

  const body = await c.req.json().catch(() => ({ username: 'admin', nickname: '本地管理员' }));
  const username = String(body.username || 'admin').trim();
  const sessionUser: UserSession = {
    id: 'usr_' + username,
    username,
    nickname: String(body.nickname || username),
    role: 'admin',
    status: 'active',
    allowedApps: ['*'],
  };

  const token = await createSessionToken(sessionUser, c.env.JWT_SECRET || DEFAULT_JWT_SECRET);
  setCookie(c, 'auth_token', token, {
    httpOnly: true,
    secure: false,
    sameSite: 'Lax',
    maxAge: 60 * 60 * 24 * 30,
    path: '/',
  });

  return c.json({ user: sessionUser, token });
});
