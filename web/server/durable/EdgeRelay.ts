import { Env } from '../types';
import { bytesToBase64 } from '../crypto';

const ALLOWED_CLIENT_TYPES = new Set([
  'offer',
  'answer',
  'ice',
  'term_open',
  'term_open_ssh',
  'term_in',
  'term_resize',
  'term_close',
]);

interface AgentEntry {
  deviceId: string;
  ownerId: string;
  ws: WebSocket;
  connectedAt: number;
  lastSeen: number;
  remoteAddr: string;
  sysinfo?: any;
}

interface ClientEntry {
  sessionId: string;
  deviceId: string;
  userId: string;
  mode: string;
  ws: WebSocket;
}

interface PendingHTTP {
  resolve: (val: any) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * EdgeRelay Durable Object:
 * 1. Serves as zero-ECS emergency WebRTC/WSS signaling fallback whenever all ECS relay nodes are offline/expired.
 * 2. Supports HTTP reverse-proxy & SSH-over-WSS tunneling for devices connected directly to Cloudflare Edge.
 */
export class EdgeRelay {
  private agents = new Map<string, AgentEntry>();
  private clients = new Map<string, ClientEntry>();
  private httpWaiters = new Map<string, PendingHTTP>();
  private sshStreams = new Map<string, { deviceId: string; ws: WebSocket }>();

  constructor(private state: DurableObjectState, private env: Env) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/health') {
      return Response.json({
        ok: true,
        mode: 'cf-edge-do-emergency',
        online_agents: this.agents.size,
        sessions: this.clients.size,
        turn_enabled: false,
        ts: Date.now(),
      });
    }

    if (url.pathname === '/internal/online') {
      const ownerId = url.searchParams.get('owner_id') || '';
      const devices: any[] = [];
      for (const a of this.agents.values()) {
        if (ownerId && a.ownerId !== ownerId) continue;
        devices.push({
          device_id: a.deviceId,
          owner_id: a.ownerId,
          connected_at: a.connectedAt,
          last_seen: a.lastSeen,
          remote_addr: a.remoteAddr,
          sysinfo: a.sysinfo,
          via_edge_do: true,
        });
      }
      return Response.json({ devices, ts: Date.now() });
    }

    if (url.pathname === '/internal/proxy-http') {
      const deviceId = url.searchParams.get('device_id') || '';
      const agent = this.agents.get(deviceId);
      if (!agent) {
        return Response.json({ error: 'device offline' }, { status: 502 });
      }
      const reqPayload = await request.json().catch(() => null);
      if (!reqPayload) return Response.json({ error: 'invalid payload' }, { status: 400 });

      const reqId = 'dohpr_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12);
      const promise = new Promise<any>((resolve) => {
        const timer = setTimeout(() => {
          this.httpWaiters.delete(reqId);
          resolve({ status: 504, error: 'proxy timeout' });
        }, 25000);
        this.httpWaiters.set(reqId, { resolve, timer });
      });

      agent.ws.send(JSON.stringify({ type: 'http_proxy_req', device_id: deviceId, req_id: reqId, payload: reqPayload }));
      const resp = await promise;
      return Response.json(resp);
    }

    if (url.pathname === '/ws/agent') {
      return this.handleAgentWS(request, url);
    }
    if (url.pathname === '/ws/client') {
      return this.handleClientWS(request, url);
    }
    if (url.pathname === '/ws/ssh-tcp') {
      return this.handleSSHTcpWS(request, url);
    }

    return new Response('Not Found', { status: 404 });
  }

  private handleAgentWS(request: Request, url: URL): Response {
    const deviceId = url.searchParams.get('device_id') || '';
    const ownerId = url.searchParams.get('owner_id') || '';
    if (!deviceId) return new Response('missing device_id', { status: 400 });

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();

    const old = this.agents.get(deviceId);
    if (old) {
      try {
        old.ws.close(1000, 'replaced');
      } catch {}
    }

    const entry: AgentEntry = {
      deviceId,
      ownerId,
      ws: server,
      connectedAt: Date.now(),
      lastSeen: Date.now(),
      remoteAddr: request.headers.get('cf-connecting-ip') || '',
    };
    this.agents.set(deviceId, entry);

    server.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        entry.lastSeen = Date.now();
        switch (msg.type) {
          case 'status':
            entry.sysinfo = msg.payload;
            break;
          case 'answer':
          case 'offer':
          case 'ice':
          case 'term_out':
          case 'term_exit':
          case 'error': {
            const cl = msg.session_id ? this.clients.get(msg.session_id) : undefined;
            if (cl) cl.ws.send(JSON.stringify(msg));
            break;
          }
          case 'http_proxy_resp': {
            const w = msg.req_id ? this.httpWaiters.get(msg.req_id) : undefined;
            if (w) {
              clearTimeout(w.timer);
              this.httpWaiters.delete(msg.req_id);
              w.resolve(msg.payload);
            }
            break;
          }
          case 'ssh_tcp_data': {
            const st = msg.req_id ? this.sshStreams.get(msg.req_id) : undefined;
            if (st && msg.payload?.b64) {
              const raw = Uint8Array.from(atob(msg.payload.b64), (c) => c.charCodeAt(0));
              st.ws.send(raw);
            }
            break;
          }
          case 'ssh_tcp_close': {
            const st = msg.req_id ? this.sshStreams.get(msg.req_id) : undefined;
            if (st) {
              this.sshStreams.delete(msg.req_id);
              try {
                st.ws.close(1000, 'closed');
              } catch {}
            }
            break;
          }
        }
      } catch {}
    });

    const cleanup = () => {
      if (this.agents.get(deviceId) === entry) {
        this.agents.delete(deviceId);
        for (const cl of this.clients.values()) {
          if (cl.deviceId === deviceId) {
            try {
              cl.ws.send(JSON.stringify({ type: 'session_end', session_id: cl.sessionId, error: 'agent disconnected' }));
            } catch {}
          }
        }
      }
    };
    server.addEventListener('close', cleanup);
    server.addEventListener('error', cleanup);

    return new Response(null, { status: 101, webSocket: client });
  }

  private handleClientWS(request: Request, url: URL): Response {
    const deviceId = url.searchParams.get('device_id') || '';
    const sessionId = url.searchParams.get('session_id') || '';
    const userId = url.searchParams.get('user_id') || '';
    const mode = url.searchParams.get('mode') || 'full';
    const iceJson = url.searchParams.get('ice') || '[]';

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();

    const agent = this.agents.get(deviceId);
    if (!agent) {
      server.send(JSON.stringify({ type: 'error', session_id: sessionId, error: 'device offline' }));
      server.close(1000, 'offline');
      return new Response(null, { status: 101, webSocket: client });
    }

    const entry: ClientEntry = { sessionId, deviceId, userId, mode, ws: server };
    this.clients.set(sessionId, entry);

    let iceServers = [];
    try {
      iceServers = JSON.parse(iceJson);
    } catch {}

    agent.ws.send(
      JSON.stringify({
        type: 'session_start',
        session_id: sessionId,
        device_id: deviceId,
        payload: { mode, user_id: userId, ice_servers: iceServers },
      })
    );
    server.send(
      JSON.stringify({
        type: 'peer_ready',
        session_id: sessionId,
        device_id: deviceId,
        payload: { sysinfo: agent.sysinfo || {} },
      })
    );

    server.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (!msg || typeof msg.type !== 'string' || !ALLOWED_CLIENT_TYPES.has(msg.type)) {
          return;
        }
        msg.session_id = sessionId;
        msg.device_id = deviceId;
        const ag = this.agents.get(deviceId);
        if (ag) ag.ws.send(JSON.stringify(msg));
      } catch {}
    });

    const cleanup = () => {
      if (this.clients.get(sessionId) === entry) {
        this.clients.delete(sessionId);
        const ag = this.agents.get(deviceId);
        if (ag) {
          try {
            ag.ws.send(JSON.stringify({ type: 'session_end', session_id: sessionId, device_id: deviceId }));
          } catch {}
        }
      }
    };
    server.addEventListener('close', cleanup);
    server.addEventListener('error', cleanup);

    return new Response(null, { status: 101, webSocket: client });
  }

  private handleSSHTcpWS(request: Request, url: URL): Response {
    const deviceId = url.searchParams.get('device_id') || '';
    const port = parseInt(url.searchParams.get('port') || '22', 10) || 22;

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();

    const agent = this.agents.get(deviceId);
    if (!agent) {
      server.close(1013, 'device offline');
      return new Response(null, { status: 101, webSocket: client });
    }

    const reqId = 'dossh_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12);
    this.sshStreams.set(reqId, { deviceId, ws: server });
    agent.ws.send(JSON.stringify({ type: 'ssh_tcp_open', device_id: deviceId, req_id: reqId, payload: { port } }));

    server.addEventListener('message', (ev) => {
      const ag = this.agents.get(deviceId);
      if (!ag) return;
      let bytes: Uint8Array;
      if (ev.data instanceof ArrayBuffer) {
        bytes = new Uint8Array(ev.data);
      } else {
        bytes = new TextEncoder().encode(String(ev.data));
      }
      ag.ws.send(JSON.stringify({ type: 'ssh_tcp_data', device_id: deviceId, req_id: reqId, payload: { b64: bytesToBase64(bytes) } }));
    });

    const cleanup = () => {
      this.sshStreams.delete(reqId);
      const ag = this.agents.get(deviceId);
      if (ag) {
        try {
          ag.ws.send(JSON.stringify({ type: 'ssh_tcp_close', device_id: deviceId, req_id: reqId }));
        } catch {}
      }
    };
    server.addEventListener('close', cleanup);
    server.addEventListener('error', cleanup);

    return new Response(null, { status: 101, webSocket: client });
  }
}
