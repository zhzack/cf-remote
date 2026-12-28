export async function fetchApi<T = any>(url: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers || {});
  if (!headers.has('Content-Type') && !(options.body instanceof FormData)) {
    headers.set('Content-Type', 'application/json');
  }

  if (typeof window !== 'undefined' && !headers.has('Authorization')) {
    const ssoToken = sessionStorage.getItem('sso_token') || localStorage.getItem('cf_remote_sso_token');
    if (ssoToken) {
      headers.set('Authorization', `Bearer ${ssoToken}`);
    }
  }

  const res = await fetch(url, {
    ...options,
    credentials: 'include',
    headers,
  });

  const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null;

  if (!res.ok) {
    if (
      res.status === 401 &&
      typeof window !== 'undefined' &&
      !url.includes('/api/auth/me') &&
      !url.includes('/api/auth/login')
    ) {
      window.dispatchEvent(new CustomEvent('auth:unauthorized'));
    }
    throw new Error(data?.error || `请求失败 (${res.status})`);
  }

  return data as T;
}
