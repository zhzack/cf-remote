import { Env } from './types';

export async function dispatchUserWebhook(
  env: Env,
  userId: string,
  event: 'pair' | 'connect' | 'ssh_deploy' | 'relay_switch',
  data: Record<string, unknown>
) {
  try {
    const row = await env.DB.prepare('SELECT webhook_url, webhook_events FROM user_settings WHERE user_id = ?')
      .bind(userId)
      .first<{ webhook_url: string; webhook_events: string }>();

    if (!row || !row.webhook_url) return;

    let allowed: string[] = ['pair', 'connect', 'ssh_deploy'];
    try {
      const parsed = JSON.parse(row.webhook_events || '[]');
      if (Array.isArray(parsed)) allowed = parsed;
    } catch {}
    if (!allowed.includes('*') && !allowed.includes(event)) return;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    await fetch(row.webhook_url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'cf-remote-webhook/0.2',
        'X-CF-Remote-Event': event,
      },
      body: JSON.stringify({
        source: 'cf-remote',
        event,
        timestamp: new Date().toISOString(),
        ...data,
      }),
      signal: controller.signal,
    }).catch(() => {});
    clearTimeout(timer);
  } catch {}
}
