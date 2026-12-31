import { createApiClient } from '@b1uegrey/cf-client';

export const fetchApi = createApiClient({
  localTokenKey: 'cf_remote_sso_token',
  dispatchUnauthorized: true,
  defaultErrorPrefix: '请求失败',
});
