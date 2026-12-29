import { Env, RelayNodeRow } from './types';

export interface ActiveRelayConfig {
  id: string;
  name: string;
  httpUrl: string;
  wsUrl: string;
  directWsUrl: string;
  directHttpUrl: string;
  directTlsWsUrl: string;
  directTlsHttpUrl: string;
  directTlsPin: string;
  turnHost: string;
  turnPort: string;
  relaySecret: string;
  turnSecret: string;
  isFallbackDO: boolean;
}

function buildDirectWsUrl(turnHost: string, envDirect?: string): string {
  if (envDirect) return envDirect.replace(/\/+$/, '');
  if (turnHost && /^\d+\.\d+\.\d+\.\d+$/.test(turnHost.trim())) {
    return `ws://${turnHost.trim()}:8001/_cf_remote`;
  }
  return '';
}

function buildDirectTlsWsUrl(turnHost: string, tlsPin?: string, envDirectTls?: string): string {
  if (envDirectTls) return envDirectTls.replace(/\/+$/, '');
  if (tlsPin && turnHost && /^\d+\.\d+\.\d+\.\d+$/.test(turnHost.trim())) {
    return `wss://${turnHost.trim()}:8443/_cf_remote`;
  }
  return '';
}

function wsToHttpUrl(wsUrl: string): string {
  if (!wsUrl) return '';
  return wsUrl.replace(/^wss:\/\//i, 'https://').replace(/^ws:\/\//i, 'http://').replace(/\/+$/, '');
}

export async function getActiveRelayConfig(env: Env, origin?: string): Promise<ActiveRelayConfig> {
  try {
    const row = await env.DB.prepare(
      'SELECT * FROM relay_nodes WHERE enabled = 1 ORDER BY is_active DESC, updated_at DESC LIMIT 1'
    ).first<RelayNodeRow>();

    if (row) {
      const turnHost = row.turn_host || '';
      const directWsUrl = buildDirectWsUrl(turnHost, env.DIRECT_WS_URL);
      const directTlsPin = (env.DIRECT_TLS_PIN || '').trim().toLowerCase();
      const directTlsWsUrl = buildDirectTlsWsUrl(turnHost, directTlsPin, env.DIRECT_TLS_WS_URL);
      return {
        id: row.id,
        name: row.name,
        httpUrl: row.http_url.replace(/\/+$/, ''),
        wsUrl: row.ws_url.replace(/\/+$/, ''),
        directWsUrl,
        directHttpUrl: wsToHttpUrl(directWsUrl),
        directTlsWsUrl,
        directTlsHttpUrl: wsToHttpUrl(directTlsWsUrl),
        directTlsPin,
        turnHost,
        turnPort: String(row.turn_port || 3478),
        relaySecret: row.relay_secret,
        turnSecret: row.turn_secret,
        isFallbackDO: false,
      };
    }
  } catch {}

  if (env.RELAY_HTTP_URL && env.RELAY_WS_URL) {
    const turnHost = env.TURN_HOST || '';
    const directWsUrl = buildDirectWsUrl(turnHost, env.DIRECT_WS_URL);
    const directTlsPin = (env.DIRECT_TLS_PIN || '').trim().toLowerCase();
    const directTlsWsUrl = buildDirectTlsWsUrl(turnHost, directTlsPin, env.DIRECT_TLS_WS_URL);
    return {
      id: 'default_env',
      name: '默认主中继 (Env)',
      httpUrl: env.RELAY_HTTP_URL.replace(/\/+$/, ''),
      wsUrl: env.RELAY_WS_URL.replace(/\/+$/, ''),
      directWsUrl,
      directHttpUrl: wsToHttpUrl(directWsUrl),
      directTlsWsUrl,
      directTlsHttpUrl: wsToHttpUrl(directTlsWsUrl),
      directTlsPin,
      turnHost,
      turnPort: env.TURN_PORT || '3478',
      relaySecret: env.RELAY_SECRET || 'rc_dev_relay_secret_change_me',
      turnSecret: env.TURN_SECRET || 'rc_dev_turn_secret_change_me',
      isFallbackDO: false,
    };
  }

  const baseOrigin = (origin || 'https://remote.b1uegrey.xyz').replace(/\/+$/, '');
  const wsOrigin = baseOrigin.replace(/^http/, 'ws');
  return {
    id: 'cf_edge_do',
    name: 'Cloudflare Edge 应急信令',
    httpUrl: `${baseOrigin}/api/edge-relay`,
    wsUrl: `${wsOrigin}/api/edge-ws`,
    directWsUrl: '',
    directHttpUrl: '',
    directTlsWsUrl: '',
    directTlsHttpUrl: '',
    directTlsPin: '',
    turnHost: '',
    turnPort: '3478',
    relaySecret: env.RELAY_SECRET || 'rc_dev_relay_secret_change_me',
    turnSecret: env.TURN_SECRET || 'rc_dev_turn_secret_change_me',
    isFallbackDO: true,
  };
}

export function getEmergencyDOWsUrl(origin: string): string {
  return origin.replace(/\/+$/, '').replace(/^http/, 'ws') + '/api/edge-ws/agent';
}

export function getEmergencyDOClientWsUrl(origin: string): string {
  return origin.replace(/\/+$/, '').replace(/^http/, 'ws') + '/api/edge-ws/client';
}

export function slugifyName(input: string, fallback = 'dev'): string {
  const cleaned = (input || '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/--+/g, '-')
    .slice(0, 28);
  return cleaned || fallback;
}
