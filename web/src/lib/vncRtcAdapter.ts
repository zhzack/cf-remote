import { VNCTicketResponse } from '../types';

export type VNCRtcRoute = 'lan' | 'p2p' | 'turn';

type EventHandler = ((ev: any) => void) | null;
type Listener = EventListenerOrEventListenerObject;

const MAX_SCTP_CHUNK = 16384;

function isPrivateIPv4(ip: string | undefined): boolean {
  if (!ip) return false;
  return (
    ip.startsWith('192.168.') ||
    ip.startsWith('10.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(ip) ||
    ip === '127.0.0.1'
  );
}

export async function detectVNCRtcRoute(pc: RTCPeerConnection): Promise<VNCRtcRoute> {
  try {
    const stats = await pc.getStats();
    let selectedPair: any = null;
    const candidates = new Map<string, any>();
    stats.forEach((report: any) => {
      if (report.type === 'local-candidate' || report.type === 'remote-candidate') {
        candidates.set(report.id, report);
      }
      if (report.type === 'candidate-pair' && (report.selected || report.nominated || report.state === 'succeeded')) {
        if (!selectedPair || report.selected || report.nominated) {
          selectedPair = report;
        }
      }
    });
    if (selectedPair) {
      const local = candidates.get(selectedPair.localCandidateId);
      const remote = candidates.get(selectedPair.remoteCandidateId);
      if (local?.candidateType === 'relay' || remote?.candidateType === 'relay') {
        return 'turn';
      }
      if (
        local?.candidateType === 'host' &&
        remote?.candidateType === 'host' &&
        (isPrivateIPv4(remote?.address || remote?.ip) || isPrivateIPv4(local?.address || local?.ip))
      ) {
        return 'lan';
      }
      return 'p2p';
    }
  } catch {}
  return 'p2p';
}

/**
 * WebSocket-compatible wrapper around an open RTCDataChannel (`tcp:127.0.0.1:<port>`)
 * that satisfies `@novnc/novnc`'s `Websock.attach(rawChannel)` contract and buffers
 * any RFB server greeting bytes arriving between `dc.onopen` and `new RFB(...)`.
 */
export class VNCRtcChannelAdapter {
  public readonly protocol = '';

  private dc: RTCDataChannel;
  private pc: RTCPeerConnection;
  private ws: WebSocket;
  private closed = false;
  private closeDispatched = false;
  private routeTimer: number | null = null;

  private _binaryType: BinaryType = 'arraybuffer';
  private _onopen: EventHandler = null;
  private _onmessage: EventHandler = null;
  private _onclose: EventHandler = null;
  private _onerror: EventHandler = null;
  private listeners = new Map<string, Set<Listener>>();

  private earlyQueue: ArrayBuffer[] = [];
  private flushingEarly = false;
  public rxBytes = 0;
  public txBytes = 0;
  public rxChunks = 0;

  constructor(dc: RTCDataChannel, pc: RTCPeerConnection, ws: WebSocket) {
    this.dc = dc;
    this.pc = pc;
    this.ws = ws;
    try {
      this.dc.binaryType = 'arraybuffer';
    } catch {}

    this.dc.onmessage = (ev: MessageEvent) => {
      if (this.closed) return;
      if (ev.data instanceof ArrayBuffer) {
        this.handleIncomingBuffer(ev.data);
      } else if (ArrayBuffer.isView(ev.data)) {
        const view = ev.data;
        const copy = new Uint8Array(view.byteLength);
        copy.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
        this.handleIncomingBuffer(copy.buffer);
      } else if (ev.data instanceof Blob) {
        ev.data
          .arrayBuffer()
          .then((buf) => {
            if (!this.closed) this.handleIncomingBuffer(buf);
          })
          .catch(() => {});
      }
    };

    this.dc.onclose = () => {
      this.teardown(true);
    };

    this.dc.onerror = (ev) => {
      this.emit('error', ev);
    };

    this.pc.onconnectionstatechange = () => {
      const st = this.pc.connectionState;
      if (st === 'failed' || st === 'closed') {
        this.teardown(false);
      }
    };
  }

  public setRouteRefreshTimer(timerId: number) {
    this.routeTimer = timerId;
  }

  get readyState(): number {
    if (this.closed) return WebSocket.CLOSED;
    switch (this.dc.readyState) {
      case 'connecting':
        return WebSocket.CONNECTING;
      case 'open':
        return WebSocket.OPEN;
      case 'closing':
        return WebSocket.CLOSING;
      default:
        return WebSocket.CLOSED;
    }
  }

  get binaryType(): BinaryType {
    return this._binaryType;
  }

  set binaryType(val: BinaryType) {
    this._binaryType = val;
    try {
      this.dc.binaryType = val === 'blob' ? 'blob' : 'arraybuffer';
    } catch {}
  }

  get bufferedAmount(): number {
    try {
      return this.dc.bufferedAmount;
    } catch {
      return 0;
    }
  }

  get onopen(): EventHandler {
    return this._onopen;
  }

  set onopen(fn: EventHandler) {
    this._onopen = fn;
  }

  get onmessage(): EventHandler {
    return this._onmessage;
  }

  set onmessage(fn: EventHandler) {
    this._onmessage = fn;
    if (fn && this.earlyQueue.length > 0 && !this.flushingEarly) {
      this.flushingEarly = true;
      // Defer by a microtask so RFB._connect() completes `_socketOpen()` synchronously first.
      queueMicrotask(() => this.flushEarlyQueue());
    }
  }

  get onclose(): EventHandler {
    return this._onclose;
  }

  set onclose(fn: EventHandler) {
    this._onclose = fn;
  }

  get onerror(): EventHandler {
    return this._onerror;
  }

  set onerror(fn: EventHandler) {
    this._onerror = fn;
  }

  public addEventListener(type: string, listener: Listener) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  public removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener);
  }

  public send(data: string | ArrayBufferLike | Blob | ArrayBufferView) {
    if (this.closed || this.dc.readyState !== 'open') return;
    if (ArrayBuffer.isView(data)) {
      const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      this.txBytes += bytes.byteLength;
      this.sendBytes(bytes);
    } else if (data instanceof ArrayBuffer) {
      this.txBytes += data.byteLength;
      this.sendBytes(new Uint8Array(data));
    } else {
      this.dc.send(data as any);
    }
  }

  public async getLiveStats(): Promise<{ rttMs: number; route: VNCRtcRoute; rxBytes: number; txBytes: number }> {
    let rttMs = 0;
    let route: VNCRtcRoute = 'p2p';
    try {
      const stats = await this.pc.getStats();
      let selectedPair: any = null;
      const candidates = new Map<string, any>();
      stats.forEach((report: any) => {
        if (report.type === 'local-candidate' || report.type === 'remote-candidate') {
          candidates.set(report.id, report);
        }
        if (report.type === 'candidate-pair' && (report.selected || report.nominated || report.state === 'succeeded')) {
          if (!selectedPair || report.selected || report.nominated) {
            selectedPair = report;
          }
        }
      });
      if (selectedPair) {
        if (typeof selectedPair.currentRoundTripTime === 'number') {
          rttMs = Math.round(selectedPair.currentRoundTripTime * 1000);
        }
        const local = candidates.get(selectedPair.localCandidateId);
        const remote = candidates.get(selectedPair.remoteCandidateId);
        if (local?.candidateType === 'relay' || remote?.candidateType === 'relay') {
          route = 'turn';
        } else if (
          local?.candidateType === 'host' &&
          remote?.candidateType === 'host' &&
          (isPrivateIPv4(remote?.address || remote?.ip) || isPrivateIPv4(local?.address || local?.ip))
        ) {
          route = 'lan';
        }
      }
    } catch {}
    return { rttMs, route, rxBytes: this.rxBytes, txBytes: this.txBytes };
  }

  public close() {
    this.teardown(true);
  }

  private sendBytes(bytes: Uint8Array) {
    if (bytes.byteLength <= MAX_SCTP_CHUNK) {
      this.dc.send(bytes as any);
      return;
    }
    for (let offset = 0; offset < bytes.byteLength; offset += MAX_SCTP_CHUNK) {
      const end = Math.min(offset + MAX_SCTP_CHUNK, bytes.byteLength);
      this.dc.send(bytes.subarray(offset, end) as any);
    }
  }

  private handleIncomingBuffer(buf: ArrayBuffer) {
    this.rxBytes += buf.byteLength;
    this.rxChunks += 1;
    if (this._onmessage && !this.flushingEarly && this.earlyQueue.length === 0) {
      this.emit('message', { data: buf });
      return;
    }
    this.earlyQueue.push(buf);
    if (this._onmessage && !this.flushingEarly) {
      this.flushingEarly = true;
      queueMicrotask(() => this.flushEarlyQueue());
    }
  }

  private flushEarlyQueue() {
    this.flushingEarly = false;
    while (this.earlyQueue.length > 0 && this._onmessage && !this.closed) {
      const next = this.earlyQueue.shift()!;
      this.emit('message', { data: next });
    }
  }

  private emit(type: 'open' | 'message' | 'close' | 'error', ev: any) {
    const handler =
      type === 'open'
        ? this._onopen
        : type === 'message'
        ? this._onmessage
        : type === 'close'
        ? this._onclose
        : this._onerror;
    try {
      handler?.(ev);
    } catch {}
    const set = this.listeners.get(type);
    if (set) {
      for (const listener of Array.from(set)) {
        try {
          if (typeof listener === 'function') listener(ev);
          else listener.handleEvent(ev);
        } catch {}
      }
    }
  }

  private teardown(wasClean: boolean) {
    if (this.routeTimer !== null) {
      window.clearTimeout(this.routeTimer);
      this.routeTimer = null;
    }
    const hadNotClosed = !this.closed;
    this.closed = true;
    this.earlyQueue = [];

    if (hadNotClosed) {
      try {
        this.dc.onmessage = null;
        this.dc.onclose = null;
        this.dc.onerror = null;
        if (this.dc.readyState === 'open' || this.dc.readyState === 'connecting') {
          this.dc.close();
        }
      } catch {}
      try {
        this.pc.onconnectionstatechange = null;
        this.pc.close();
      } catch {}
      try {
        this.ws.onopen = null;
        this.ws.onmessage = null;
        this.ws.onerror = null;
        this.ws.onclose = null;
        if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
          this.ws.close();
        }
      } catch {}
    }

    if (!this.closeDispatched) {
      this.closeDispatched = true;
      this.emit('close', { code: wasClean ? 1000 : 1006, reason: '', wasClean });
    }
  }
}

export interface ConnectVNCRtcOptions {
  rtc: NonNullable<VNCTicketResponse['rtc']>;
  deviceId: string;
  port: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onRouteUpdate?: (route: VNCRtcRoute) => void;
}

export interface ConnectVNCRtcResult {
  adapter: VNCRtcChannelAdapter;
  route: VNCRtcRoute;
}

/**
 * Establishes a WebRTC RTCPeerConnection via `ticket.rtc` signaling WS and opens an
 * ordered binary DataChannel labeled `tcp:127.0.0.1:<port>` wrapped for `@novnc/novnc`.
 * Rejects cleanly on timeout/failure so callers can fall back to `ticket.ws_url`.
 */
export function connectVNCOverRTC(opts: ConnectVNCRtcOptions): Promise<ConnectVNCRtcResult> {
  const { rtc, deviceId, port, timeoutMs = 3500, signal, onRouteUpdate } = opts;

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('aborted'));
      return;
    }

    let settled = false;
    let pc: RTCPeerConnection | null = null;
    let dc: RTCDataChannel | null = null;
    let adapter: VNCRtcChannelAdapter | null = null;
    let remoteDescSet = false;
    const pendingICE: RTCIceCandidateInit[] = [];

    const base = rtc.relay_ws_url.replace(/\/+$/, '');
    const path = base.includes('/edge-ws/client') || base.endsWith('/ws/client') ? base : `${base}/ws/client`;
    const sep = path.includes('?') ? '&' : '?';
    const wsUrl = `${path}${sep}token=${encodeURIComponent(rtc.token)}`;

    const ws = new WebSocket(wsUrl);

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (adapter) {
        adapter.close();
      } else {
        try {
          dc?.close();
        } catch {}
        try {
          pc?.close();
        } catch {}
        try {
          ws.close();
        } catch {}
      }
      reject(err);
    };

    const onAbort = () => fail(new Error('aborted'));
    signal?.addEventListener('abort', onAbort);

    const timer = window.setTimeout(() => {
      fail(new Error('WebRTC VNC handshake timeout'));
    }, timeoutMs);

    const sendSig = (type: string, payload?: unknown) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            type,
            session_id: rtc.session_id,
            device_id: deviceId,
            payload,
          })
        );
      }
    };

    const startPeer = async () => {
      try {
        pc = new RTCPeerConnection({
          iceServers: rtc.ice_servers,
          iceCandidatePoolSize: 2,
        });

        pc.onicecandidate = (ev) => {
          if (ev.candidate) {
            sendSig('ice', ev.candidate.toJSON());
          }
        };

        pc.onconnectionstatechange = () => {
          if (!settled && pc && (pc.connectionState === 'failed' || pc.connectionState === 'closed')) {
            fail(new Error(`WebRTC state ${pc.connectionState}`));
          }
        };

        dc = pc.createDataChannel(`tcp:127.0.0.1:${port}`, { ordered: true });
        dc.binaryType = 'arraybuffer';
        // Create adapter immediately so early incoming RFB greeting bytes are buffered before RFB attaches.
        adapter = new VNCRtcChannelAdapter(dc, pc, ws);

        dc.onopen = async () => {
          if (settled || !pc || !dc || !adapter) return;
          const route = await detectVNCRtcRoute(pc);
          if (settled || signal?.aborted || dc.readyState !== 'open') {
            fail(new Error('DataChannel closed before attach'));
            return;
          }
          settled = true;
          window.clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);

          const activePc = pc;
          const activeAdapter = adapter;
          let lastRoute = route;
          const refreshId = window.setTimeout(async () => {
            if (activeAdapter.readyState !== WebSocket.OPEN) return;
            const nextRoute = await detectVNCRtcRoute(activePc);
            if (nextRoute !== lastRoute) {
              lastRoute = nextRoute;
              onRouteUpdate?.(nextRoute);
            }
          }, 1200);
          activeAdapter.setRouteRefreshTimer(refreshId);

          resolve({ adapter: activeAdapter, route });
        };

        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        sendSig('offer', offer);
      } catch (err: any) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    };

    ws.onmessage = async (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        switch (msg.type) {
          case 'peer_ready':
            await startPeer();
            break;
          case 'answer':
            if (pc && msg.payload) {
              await pc.setRemoteDescription(new RTCSessionDescription(msg.payload));
              remoteDescSet = true;
              while (pendingICE.length > 0) {
                const cand = pendingICE.shift()!;
                try {
                  await pc.addIceCandidate(new RTCIceCandidate(cand));
                } catch {}
              }
            }
            break;
          case 'ice':
            if (pc && msg.payload) {
              if (!remoteDescSet) {
                pendingICE.push(msg.payload);
              } else {
                try {
                  await pc.addIceCandidate(new RTCIceCandidate(msg.payload));
                } catch {}
              }
            }
            break;
          case 'session_end':
            if (!settled) {
              fail(new Error(msg.error || 'session ended'));
            } else {
              adapter?.close();
            }
            break;
          case 'error':
            if (!settled) {
              fail(new Error(msg.error || 'signaling error'));
            }
            break;
        }
      } catch {}
    };

    ws.onerror = () => {
      if (!settled) fail(new Error('signaling websocket error'));
    };

    ws.onclose = () => {
      if (!settled) fail(new Error('signaling websocket closed'));
    };
  });
}
