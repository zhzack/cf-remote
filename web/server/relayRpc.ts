import { Env } from './types';
import { signRelayTicket } from './crypto';
import { ActiveRelayConfig, getActiveRelayConfig } from './relayResolver';

export interface AgentRPCResult<T = any> {
  ok: boolean;
  status: number;
  data?: T;
  raw?: any;
  error?: string;
  active?: ActiveRelayConfig;
}

/**
 * Call an online Agent RPC method through the active ECS Relay `/internal/agent-rpc`.
 */
export async function callAgentRPC<T = any>(
  env: Env,
  origin: string,
  deviceId: string,
  type: string,
  payload: Record<string, unknown> = {},
  timeoutSec = 25,
  ownerId = ''
): Promise<AgentRPCResult<T>> {
  const active = await getActiveRelayConfig(env, origin);
  if (active.isFallbackDO) {
    return {
      ok: false,
      status: 503,
      error: '当前处于无 ECS 应急模式，暂不支持 Agent RPC 调用',
      active,
    };
  }

  const safeTimeout = Math.min(300, Math.max(1, Math.floor(timeoutSec || 25)));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), (safeTimeout + 5) * 1000);

  try {
    const bodyObj: Record<string, unknown> = {
      device_id: deviceId,
      type,
      payload,
      timeout_sec: safeTimeout,
    };
    if (ownerId) {
      bodyObj.owner_id = ownerId;
    }

    const res = await fetch(`${active.httpUrl}/internal/agent-rpc`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Relay-Secret': active.relaySecret,
      },
      body: JSON.stringify(bodyObj),
      signal: controller.signal,
    });
    clearTimeout(timer);

    const raw: any = await res.json().catch(() => null);
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        raw,
        error: String(raw?.error || `Agent RPC ${type} 失败 (${res.status})`),
        active,
      };
    }

    if (raw && raw.ok === false) {
      return {
        ok: false,
        status: res.status,
        raw,
        data: (raw.data !== undefined ? raw.data : raw) as T,
        error: String(raw.error || `Agent RPC ${type} 执行失败`),
        active,
      };
    }

    const data = (raw && raw.data !== undefined ? raw.data : raw) as T;
    return {
      ok: true,
      status: res.status,
      data,
      raw,
      active,
    };
  } catch (e: any) {
    clearTimeout(timer);
    return {
      ok: false,
      status: e?.name === 'AbortError' ? 504 : 502,
      error: e?.name === 'AbortError' ? `Agent RPC ${type} 超时 (${safeTimeout}s)` : e?.message || '连接 ECS 中继失败',
      active,
    };
  }
}

/**
 * Signs a compact HMAC-SHA256 sync transfer token compatible with Relay `auth.go` VerifyTicket:
 * `<b64url(payload)>.<b64url(hmacSha256)>`
 */
export async function signSyncRelayToken(
  secret: string,
  srcDeviceId: string,
  dstDeviceId: string,
  ttlSec = 900
): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + Math.max(30, Math.floor(ttlSec));
  return signRelayTicket(
    {
      kind: 'sync_transfer',
      src_device_id: srcDeviceId,
      dst_device_id: dstDeviceId,
      exp,
    },
    secret
  );
}
