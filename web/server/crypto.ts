const encoder = new TextEncoder();

export function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const chunk = bytes.subarray(i, i + CHUNK_SIZE);
    parts.push(String.fromCharCode(...chunk));
  }
  return btoa(parts.join(''));
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlToBytes(b64u: string): Uint8Array<ArrayBuffer> {
  const b64 = b64u.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  return base64ToBytes(padded);
}

export async function timingSafeEqualStr(a: string, b: string): Promise<boolean> {
  const [da, db] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(a)),
    crypto.subtle.digest('SHA-256', encoder.encode(b)),
  ]);
  const ba = new Uint8Array(da);
  const bb = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < ba.length; i++) {
    diff |= ba[i] ^ bb[i];
  }
  return diff === 0 && a.length === b.length;
}

export async function signServiceCookie(serviceId: string, accessPassword: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(`cf-remote-svc-v1:${serviceId}:${accessPassword}`));
  return bytesToBase64Url(new Uint8Array(sig));
}

export async function verifyServiceCookie(
  cookieVal: string | undefined,
  serviceId: string,
  accessPassword: string,
  secret: string
): Promise<boolean> {
  if (!cookieVal || !accessPassword || !secret) return false;
  try {
    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify']
    );
    const sigBytes = base64UrlToBytes(cookieVal);
    return await crypto.subtle.verify(
      'HMAC',
      key,
      sigBytes,
      encoder.encode(`cf-remote-svc-v1:${serviceId}:${accessPassword}`)
    );
  } catch {
    return false;
  }
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(input));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function randomHex(byteLen: number): string {
  const bytes = new Uint8Array(byteLen);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function generatePairCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < 6; i++) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

export async function signRelayTicket(payload: Record<string, unknown>, secret: string): Promise<string> {
  const payloadBytes = encoder.encode(JSON.stringify(payload));
  const payloadB64 = bytesToBase64Url(payloadBytes);

  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(payloadB64));
  const sigB64 = bytesToBase64Url(new Uint8Array(sig));
  return `${payloadB64}.${sigB64}`;
}

export interface ICEServerConfig {
  urls: string[];
  username?: string;
  credential?: string;
}

export async function buildICEServers(
  identity: string,
  turnHost: string | undefined,
  turnPort: string | undefined,
  turnSecret: string | undefined,
  ttlSeconds = 24 * 3600
): Promise<ICEServerConfig[]> {
  const servers: ICEServerConfig[] = [];

  if (turnHost && turnSecret) {
    const port = turnPort || '3478';
    const expiry = Math.floor(Date.now() / 1000) + ttlSeconds;
    const username = `${expiry}:${identity}`;

    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(turnSecret),
      { name: 'HMAC', hash: 'SHA-1' },
      false,
      ['sign']
    );
    const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(username));
    const credential = bytesToBase64(new Uint8Array(mac));

    servers.push({
      urls: [`stun:${turnHost}:${port}`],
    });
    servers.push({
      urls: [`turn:${turnHost}:${port}?transport=udp`, `turn:${turnHost}:${port}?transport=tcp`],
      username,
      credential,
    });
  }

  // Public domestic & global STUN fallbacks for P2P hole-punching
  servers.push({
    urls: ['stun:stun.miwifi.com:3478', 'stun:stun.qq.com:3478', 'stun:stun.l.google.com:19302'],
  });

  return servers;
}

export function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const buf = new ArrayBuffer(bin.length);
  const out = new Uint8Array(buf);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function deriveAesKey(secret: string): Promise<CryptoKey> {
  const keyMaterial = await crypto.subtle.digest('SHA-256', encoder.encode('cf-remote-vault-v1:' + secret));
  return crypto.subtle.importKey('raw', keyMaterial, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export async function encryptVaultJson(obj: unknown, secret: string): Promise<string> {
  const key = await deriveAesKey(secret);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const plain = encoder.encode(JSON.stringify(obj));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain));
  return `v1:${bytesToBase64(iv)}:${bytesToBase64(ct)}`;
}

async function decryptVaultWithSecret<T>(enc: string, secret: string): Promise<T | null> {
  try {
    const parts = enc.split(':');
    if (parts.length !== 3) return null;
    const iv = base64ToBytes(parts[1]);
    const ct = base64ToBytes(parts[2]);
    const key = await deriveAesKey(secret);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
    return JSON.parse(new TextDecoder().decode(plain)) as T;
  } catch {
    return null;
  }
}

export async function decryptVaultJson<T = Record<string, unknown>>(
  enc: string | null | undefined,
  secret: string,
  fallbackSecret?: string
): Promise<T | null> {
  if (!enc || !enc.startsWith('v1:')) return null;
  const primary = await decryptVaultWithSecret<T>(enc, secret);
  if (primary !== null) return primary;
  if (fallbackSecret && fallbackSecret !== secret) {
    return decryptVaultWithSecret<T>(enc, fallbackSecret);
  }
  return null;
}
