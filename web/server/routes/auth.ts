import { Hono, Context } from 'hono';
import { setCookie, deleteCookie } from 'hono/cookie';
import { Env, UserSession } from '../types';
import { createSessionToken, requireAuth, resolveJwtSecret } from '../auth';

export const authRouter = new Hono<{ Bindings: Env; Variables: { user: UserSession; token: string } }>();

function isLocalLoginEnabled(c: Context<any, any, any>): boolean {
  const env = c.env as Env;
  if (Boolean(c.req.header('cf-ray'))) return false;
  if (env.DEV_LOCAL_LOGIN !== 'true') return false;
  const host = (c.req.header('host') || '').split(':')[0].toLowerCase();
  return host === 'localhost' || host === '127.0.0.1';
}

authRouter.get('/status', (c) => {
  return c.json({
    isLocal: isLocalLoginEnabled(c),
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
  const jwtSecret = resolveJwtSecret(c);
  if (!jwtSecret) {
    return c.json({ error: '服务端未配置 JWT_SECRET' }, 500);
  }

  if (!isLocalLoginEnabled(c)) {
    return c.json({ error: '请前往统一认证中心登录: https://auth.b1uegrey.xyz' }, 403);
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

  const token = await createSessionToken(sessionUser, jwtSecret);
  setCookie(c, 'auth_token', token, {
    httpOnly: true,
    secure: false,
    sameSite: 'Lax',
    maxAge: 60 * 60 * 24 * 30,
    path: '/',
  });

  return c.json({ user: sessionUser, token });
});
