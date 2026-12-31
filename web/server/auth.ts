import {
  DEV_ONLY_JWT_SECRET,
  resolveJwtSecret,
  checkJwtAccess as sharedCheckJwtAccess,
  createSessionToken,
  extractCandidateTokens,
  createRequireAuth,
} from '@b1uegrey/cf-auth';

export const DEFAULT_JWT_SECRET = DEV_ONLY_JWT_SECRET;

export { resolveJwtSecret, createSessionToken, extractCandidateTokens };

export function checkJwtAccess(payload: any): { ok: boolean; error?: string } {
  const res = sharedCheckJwtAccess(payload, {
    allowedAppIds: ['remote'],
    appLabel: '远程控制平台',
  });
  return { ok: res.ok, error: res.error };
}

export const requireAuth = createRequireAuth({
  allowedAppIds: ['remote'],
  appLabel: '远程控制平台',
  setTokenVar: true,
  missingTokenMessage: '未登录，请先前往统一认证中心登录',
});
