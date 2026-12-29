import { ConnectTicketResponse, ScreenDesc } from '../types';

export type ConnectionRoute = 'connecting' | 'lan' | 'p2p' | 'turn' | 'wss-fallback' | 'disconnected' | 'error';

export interface VideoStats {
  engine: string;
  width: number;
  height: number;
  fps: number;
  rttMs: number;
  bitrateMbps: number;
  throughputKBps: number;
  totalMB: number;
  route: ConnectionRoute;
}

export type AudioMode = 'off' | 'system' | 'mic' | 'both';

export interface AudioStatusPayload {
  mode?: AudioMode | string;
  active?: boolean;
  error?: string;
  message?: string;
}

export interface VideoQualityPreset {
  mode: 'auto' | 'h264' | 'jpeg';
  fps: number;
  quality: number;
  scale: number;
  display: number;
  enabled: boolean;
  paused?: boolean;
}

export interface SSHOpenOptions {
  host?: string;
  port?: number;
  user: string;
  password?: string;
  private_key?: string;
  cols: number;
  rows: number;
}

interface PendingFrame {
  total: number;
  received: number;
  chunks: Uint8Array[];
  w: number;
  h: number;
  ts: number;
}

export interface RemoteSessionCallbacks {
  onStateChange?: (state: ConnectionRoute, detail?: string) => void;
  onVideoStream?: (stream: MediaStream) => void;
  onAudioStream?: (stream: MediaStream) => void;
  onAudioStatus?: (status: AudioStatusPayload) => void;
  onControlOpen?: () => void;
  onJpegFrame?: (bitmap: ImageBitmap, width: number, height: number) => void;
  onVideoStats?: (stats: VideoStats) => void;
  onPeerSysInfo?: (screens: ScreenDesc[]) => void;
  onTerminalData?: (data: Uint8Array) => void;
  onTerminalExit?: (code: number) => void;
  onError?: (msg: string) => void;
}

function isPrivateIPv4(ip: string | undefined): boolean {
  if (!ip) return false;
  return (
    ip.startsWith('192.168.') ||
    ip.startsWith('10.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(ip) ||
    ip === '127.0.0.1'
  );
}

export class RemoteRTCClient {
  private ticket: ConnectTicketResponse;
  private cb: RemoteSessionCallbacks;
  private ws: WebSocket | null = null;
  private pc: RTCPeerConnection | null = null;
  private ctrlDC: RTCDataChannel | null = null;
  private videoDC: RTCDataChannel | null = null;
  private termDC: RTCDataChannel | null = null;

  private pendingFrames = new Map<number, PendingFrame>();
  private frameCounter = 0;
  private dcBytesAcc = 0;
  private dcBytesTotal = 0;
  private lastRtpBytes = 0;
  private lastStatsTs = 0;
  private currentStats: VideoStats = {
    engine: 'none',
    width: 0,
    height: 0,
    fps: 0,
    rttMs: 0,
    bitrateMbps: 0,
    throughputKBps: 0,
    totalMB: 0,
    route: 'connecting',
  };

  private statsTimer: number | null = null;
  private pingTimer: number | null = null;
  private closed = false;
  private termOpened = false;
  private pendingTermOpen: { cols: number; rows: number } | null = null;

  constructor(ticket: ConnectTicketResponse, cb: RemoteSessionCallbacks) {
    this.ticket = ticket;
    this.cb = cb;
  }

  public connect() {
    this.cb.onStateChange?.('connecting', '正在连接中继信令网关...');
    const base = this.ticket.relay_ws_url.replace(/\/+$/, '');
    const path = base.includes('/edge-ws/client') || base.endsWith('/ws/client') ? base : `${base}/ws/client`;
    const sep = path.includes('?') ? '&' : '?';
    const wsUrl = `${path}${sep}token=${encodeURIComponent(this.ticket.token)}`;
    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    ws.onopen = () => {
      this.cb.onStateChange?.('connecting', '信令已连接，等待被控端响应...');
    };

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        this.handleSignal(msg);
      } catch {}
    };

    ws.onerror = () => {
      if (!this.closed) {
        this.cb.onError?.('中继信令连接失败，请检查中继节点状态');
      }
    };

    ws.onclose = () => {
      if (!this.closed && this.currentStats.route === 'connecting') {
        this.cb.onStateChange?.('disconnected', '信令连接已断开');
      }
    };
  }

  private async handleSignal(msg: any) {
    switch (msg.type) {
      case 'peer_ready': {
        if (msg.payload?.sysinfo?.screens) {
          this.cb.onPeerSysInfo?.(msg.payload.sysinfo.screens);
        }
        await this.startWebRTC();
        break;
      }
      case 'answer': {
        if (this.pc && msg.payload) {
          await this.pc.setRemoteDescription(new RTCSessionDescription(msg.payload));
        }
        break;
      }
      case 'ice': {
        if (this.pc && msg.payload) {
          try {
            await this.pc.addIceCandidate(new RTCIceCandidate(msg.payload));
          } catch {}
        }
        break;
      }
      case 'term_out': {
        if (msg.payload?.data) {
          const bytes = msg.payload.b64
            ? Uint8Array.from(atob(msg.payload.data), (c) => c.charCodeAt(0))
            : new TextEncoder().encode(msg.payload.data);
          this.cb.onTerminalData?.(bytes);
        }
        break;
      }
      case 'term_exit': {
        this.cb.onTerminalExit?.(msg.payload?.code ?? 0);
        break;
      }
      case 'session_end': {
        this.cb.onStateChange?.('disconnected', msg.error || '远端已断开会话');
        this.close();
        break;
      }
      case 'error': {
        const errText = msg.error || '远端返回错误';
        this.cb.onError?.(errText);
        this.cb.onStateChange?.('error', errText);
        break;
      }
    }
  }

  private sendSignal(type: string, payload?: any) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(
        JSON.stringify({
          type,
          session_id: this.ticket.session_id,
          device_id: this.ticket.device.id,
          payload,
        })
      );
    }
  }

  private async startWebRTC() {
    this.cb.onStateChange?.('connecting', '正在进行局域网 / WebRTC P2P 打洞握手...');
    const pc = new RTCPeerConnection({
      iceServers: this.ticket.ice_servers,
      iceCandidatePoolSize: 2,
    });
    this.pc = pc;

    if (this.ticket.mode === 'full') {
      pc.addTransceiver('video', { direction: 'recvonly' });
      pc.addTransceiver('audio', { direction: 'recvonly' });
    }

    pc.ontrack = (ev) => {
      // Minimize WebRTC jitter buffer delay for ultra-responsive remote desktop & live audio
      try {
        const rx = ev.receiver as any;
        if (rx && 'playoutDelayHint' in rx) rx.playoutDelayHint = 0;
        if (rx && 'jitterBufferTarget' in rx) rx.jitterBufferTarget = 0;
      } catch {}
      const stream = ev.streams && ev.streams[0] ? ev.streams[0] : new MediaStream([ev.track]);
      if (ev.track.kind === 'audio') {
        this.cb.onAudioStream?.(stream);
      } else {
        this.cb.onVideoStream?.(stream);
      }
    };

    pc.onicecandidate = (ev) => {
      if (ev.candidate) {
        this.sendSignal('ice', ev.candidate.toJSON());
      }
    };

    pc.onconnectionstatechange = () => {
      if (!this.pc) return;
      const st = this.pc.connectionState;
      if (st === 'connected') {
        this.detectRouteType();
      } else if (st === 'failed') {
        if ((this.ticket.mode === 'terminal' || this.ticket.mode === 'ssh') && this.ws?.readyState === WebSocket.OPEN) {
          this.updateRoute('wss-fallback', 'P2P 不可用，终端已切换 WSS 安全通道');
        } else {
          this.updateRoute('error', 'WebRTC 连接失败，请检查 TURN 端口或网络环境');
        }
      } else if (st === 'disconnected' || st === 'closed') {
        if (!this.closed) {
          this.updateRoute('disconnected', '连接已断开');
        }
      }
    };

    // High-priority control channel (mouse/keyboard/hotkey) preempts video traffic on SCTP
    const ctrlDC = pc.createDataChannel('control', { ordered: true, priority: 'high' } as any);
    this.ctrlDC = ctrlDC;
    ctrlDC.onopen = () => {
      this.startTimers();
      this.cb.onControlOpen?.();
    };
    ctrlDC.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        const kind = msg.t || msg.type;
        if (kind === 'pong' && typeof msg.ts === 'number') {
          this.currentStats.rttMs = Math.max(1, Date.now() - msg.ts);
          this.emitStats();
        } else if (kind === 'video_info') {
          this.currentStats.engine = msg.engine || 'jpeg';
          this.currentStats.width = msg.width || 0;
          this.currentStats.height = msg.height || 0;
          this.emitStats();
        } else if (kind === 'audio_status') {
          this.cb.onAudioStatus?.({
            mode: msg.mode,
            active: msg.active,
            error: msg.error,
            message: msg.message || msg.detail,
          });
        }
      } catch {}
    };

    const videoDC = pc.createDataChannel('video', { ordered: false, maxRetransmits: 0, priority: 'low' } as any);
    videoDC.binaryType = 'arraybuffer';
    this.videoDC = videoDC;
    videoDC.onmessage = (ev) => {
      if (ev.data instanceof ArrayBuffer) {
        this.dcBytesAcc += ev.data.byteLength;
        this.dcBytesTotal += ev.data.byteLength;
        this.handleVideoPacket(new Uint8Array(ev.data));
      }
    };

    const termDC = pc.createDataChannel('terminal', { ordered: true });
    this.termDC = termDC;
    termDC.onopen = () => {
      if (this.pendingTermOpen && !this.termOpened) {
        this.openTerminal(this.pendingTermOpen.cols, this.pendingTermOpen.rows);
      }
    };
    termDC.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg.t === 'out' && msg.data) {
          const bytes = msg.b64
            ? Uint8Array.from(atob(msg.data), (c) => c.charCodeAt(0))
            : new TextEncoder().encode(msg.data);
          this.cb.onTerminalData?.(bytes);
        } else if (msg.t === 'exit') {
          this.cb.onTerminalExit?.(msg.code ?? 0);
        }
      } catch {}
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    this.sendSignal('offer', offer);
  }

  private handleVideoPacket(buf: Uint8Array) {
    if (buf.byteLength < 17) return;
    if (buf[0] !== 0x52 || buf[1] !== 0x46 || buf[2] !== 0x30 || buf[3] !== 0x31) return;
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const frameId = view.getUint32(4, false);
    const w = view.getUint16(8, false);
    const h = view.getUint16(10, false);
    const idx = view.getUint16(12, false);
    const total = view.getUint16(14, false);
    const payload = buf.subarray(17);

    if (total === 1) {
      this.decodeJpegFrame(payload, w, h);
      return;
    }

    let entry = this.pendingFrames.get(frameId);
    if (!entry) {
      const now = performance.now();
      for (const [fid, pf] of this.pendingFrames) {
        if (now - pf.ts > 2000) this.pendingFrames.delete(fid);
      }
      entry = { total, received: 0, chunks: new Array(total), w, h, ts: now };
      this.pendingFrames.set(frameId, entry);
      if (this.pendingFrames.size > 6) {
        const oldestKey = this.pendingFrames.keys().next().value;
        if (oldestKey !== undefined) this.pendingFrames.delete(oldestKey);
      }
    }

    if (idx < total && !entry.chunks[idx]) {
      entry.chunks[idx] = payload;
      entry.received++;
      if (entry.received === entry.total) {
        this.pendingFrames.delete(frameId);
        let totalLen = 0;
        for (const c of entry.chunks) totalLen += c.byteLength;
        const merged = new Uint8Array(totalLen);
        let offset = 0;
        for (const c of entry.chunks) {
          merged.set(c, offset);
          offset += c.byteLength;
        }
        this.decodeJpegFrame(merged, entry.w, entry.h);
      }
    }
  }

  private async decodeJpegFrame(bytes: Uint8Array, w: number, h: number) {
    try {
      const blob = new Blob([bytes as BlobPart], { type: 'image/jpeg' });
      const bmp = await createImageBitmap(blob);
      this.frameCounter++;
      this.currentStats.engine = 'jpeg';
      this.currentStats.width = w || bmp.width;
      this.currentStats.height = h || bmp.height;
      this.cb.onJpegFrame?.(bmp, this.currentStats.width, this.currentStats.height);
    } catch {}
  }

  private classifyRouteFromStats(stats: RTCStatsReport): { route: ConnectionRoute; detail: string } | null {
    let selectedPair: any = null;
    const candidates = new Map<string, any>();
    stats.forEach((report: any) => {
      if (report.type === 'local-candidate' || report.type === 'remote-candidate') {
        candidates.set(report.id, report);
      }
      if (report.type === 'candidate-pair' && (report.selected || report.state === 'succeeded')) {
        if (!selectedPair || report.selected) selectedPair = report;
      }
    });
    if (!selectedPair) return null;
    const local = candidates.get(selectedPair.localCandidateId);
    const remote = candidates.get(selectedPair.remoteCandidateId);
    const isRelay = local?.candidateType === 'relay' || remote?.candidateType === 'relay';
    if (isRelay) {
      return { route: 'turn', detail: '国内 ECS TURN 加密中继' };
    }
    const isLAN =
      local?.candidateType === 'host' &&
      remote?.candidateType === 'host' &&
      (isPrivateIPv4(remote?.address || remote?.ip) || isPrivateIPv4(local?.address || local?.ip));
    if (isLAN) {
      return { route: 'lan', detail: '局域网高速直连' };
    }
    return { route: 'p2p', detail: 'WebRTC P2P 直连' };
  }

  private async detectRouteType() {
    if (!this.pc) return;
    try {
      const stats = await this.pc.getStats();
      const detected = this.classifyRouteFromStats(stats);
      if (detected) {
        if (detected.route !== this.currentStats.route) {
          this.updateRoute(detected.route, detected.detail);
        }
        return;
      }
    } catch {}
    if (this.currentStats.route !== 'p2p') {
      this.updateRoute('p2p', 'WebRTC 已连接');
    }
  }

  private updateRoute(route: ConnectionRoute, detail?: string) {
    this.currentStats.route = route;
    this.cb.onStateChange?.(route, detail);
    this.emitStats();
  }

  private startTimers() {
    if (this.pingTimer) window.clearInterval(this.pingTimer);
    if (this.statsTimer) window.clearInterval(this.statsTimer);
    this.lastStatsTs = performance.now();

    this.pingTimer = window.setInterval(() => {
      this.sendControl({ t: 'ping', ts: Date.now() });
    }, 2000);

    this.statsTimer = window.setInterval(() => {
      this.collectLiveStats();
    }, 1000);
  }

  private async collectLiveStats() {
    const now = performance.now();
    const dtSec = Math.max(0.25, (now - this.lastStatsTs) / 1000);
    this.lastStatsTs = now;

    // Sweep expired incomplete JPEG frames older than 2000ms
    for (const [fid, pf] of this.pendingFrames) {
      if (now - pf.ts > 2000) {
        this.pendingFrames.delete(fid);
      }
    }

    let rtpBytesDelta = 0;
    let rtpBytesTotal = 0;
    let rtpFps = 0;
    let rtpW = 0;
    let rtpH = 0;

    if (this.pc && this.pc.connectionState === 'connected') {
      try {
        const stats = await this.pc.getStats();
        stats.forEach((r: any) => {
          if (r.type === 'inbound-rtp' && r.kind === 'video') {
            const br = Number(r.bytesReceived || 0);
            rtpBytesTotal = br;
            if (this.lastRtpBytes > 0 && br >= this.lastRtpBytes) {
              rtpBytesDelta = br - this.lastRtpBytes;
            }
            this.lastRtpBytes = br;
            if (typeof r.framesPerSecond === 'number') rtpFps = Math.round(r.framesPerSecond);
            if (r.frameWidth) rtpW = r.frameWidth;
            if (r.frameHeight) rtpH = r.frameHeight;
          }
          if (r.type === 'candidate-pair' && (r.selected || r.nominated) && typeof r.currentRoundTripTime === 'number') {
            this.currentStats.rttMs = Math.max(1, Math.round(r.currentRoundTripTime * 1000));
          }
        });
        const detected = this.classifyRouteFromStats(stats);
        if (detected && detected.route !== this.currentStats.route) {
          this.updateRoute(detected.route, detected.detail);
        }
      } catch {}
    }

    const dcDelta = this.dcBytesAcc;
    this.dcBytesAcc = 0;
    const totalDeltaBytes = rtpBytesDelta + dcDelta;
    const totalBytes = rtpBytesTotal + this.dcBytesTotal;

    const jpegFps = this.frameCounter;
    this.frameCounter = 0;

    if (this.currentStats.engine.startsWith('h264')) {
      this.currentStats.fps = rtpFps;
      if (rtpW && rtpH) {
        this.currentStats.width = rtpW;
        this.currentStats.height = rtpH;
      }
    } else {
      this.currentStats.fps = jpegFps;
    }

    this.currentStats.bitrateMbps = Number(((totalDeltaBytes * 8) / (dtSec * 1_000_000)).toFixed(2));
    this.currentStats.throughputKBps = Math.round(totalDeltaBytes / (dtSec * 1024));
    this.currentStats.totalMB = Number((totalBytes / (1024 * 1024)).toFixed(1));
    this.emitStats();
  }

  private emitStats() {
    this.cb.onVideoStats?.({ ...this.currentStats });
  }

  public getControlBufferedAmount(): number {
    return this.ctrlDC ? this.ctrlDC.bufferedAmount : 0;
  }

  public sendControl(msg: Record<string, unknown>) {
    if (this.ctrlDC && this.ctrlDC.readyState === 'open') {
      this.ctrlDC.send(JSON.stringify(msg));
    }
  }

  public updateVideoConfig(cfg: VideoQualityPreset) {
    const paused = Boolean(cfg.paused);
    this.sendControl({
      t: 'video_cfg',
      type: 'video_config',
      ...cfg,
      enabled: paused ? false : cfg.enabled,
      paused,
    });
  }

  public sendAudioConfig(mode: AudioMode) {
    this.sendControl({
      t: 'audio_config',
      type: 'audio_config',
      mode,
    });
  }

  public sendMouseMove(x: number, y: number) {
    this.sendControl({ t: 'mouse_move', x, y });
  }

  public sendMouseButton(btn: 'left' | 'right' | 'middle', down: boolean, x: number, y: number) {
    this.sendControl({ t: 'mouse_btn', btn, down, x, y });
  }

  public sendMouseWheel(dx: number, dy: number) {
    this.sendControl({ t: 'mouse_wheel', dx, dy });
  }

  public sendKey(code: string, key: string, down: boolean) {
    this.sendControl({ t: 'key', code, key, down });
  }

  public sendHotkey(keys: string[]) {
    this.sendControl({ t: 'hotkey', keys });
  }

  public sendClipboard(text: string) {
    this.sendControl({ t: 'clipboard_set', text });
  }

  public openTerminal(cols: number, rows: number) {
    this.pendingTermOpen = { cols, rows };
    if (this.termDC && this.termDC.readyState === 'open') {
      this.termOpened = true;
      this.termDC.send(JSON.stringify({ t: 'open', cols, rows }));
    } else if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.termOpened = true;
      this.sendSignal('term_open', { cols, rows });
    }
  }

  public openSSHTerminal(opts: SSHOpenOptions) {
    const payload = {
      t: 'open_ssh',
      host: opts.host || '127.0.0.1',
      port: opts.port || 22,
      user: opts.user,
      password: opts.password || '',
      private_key: opts.private_key || '',
      cols: opts.cols || 120,
      rows: opts.rows || 32,
    };
    this.termOpened = true;
    if (this.termDC && this.termDC.readyState === 'open') {
      this.termDC.send(JSON.stringify(payload));
    } else if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.sendSignal('term_open_ssh', payload);
    }
  }

  public sendTerminalInput(text: string) {
    if (this.termDC && this.termDC.readyState === 'open') {
      this.termDC.send(JSON.stringify({ t: 'in', data: text }));
    } else if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.sendSignal('term_in', { data: text });
    }
  }

  public resizeTerminal(cols: number, rows: number) {
    if (this.termDC && this.termDC.readyState === 'open') {
      this.termDC.send(JSON.stringify({ t: 'resize', cols, rows }));
    } else if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.sendSignal('term_resize', { cols, rows });
    }
  }

  public close() {
    if (this.closed) return;
    this.closed = true;
    if (this.pingTimer) window.clearInterval(this.pingTimer);
    if (this.statsTimer) window.clearInterval(this.statsTimer);
    try {
      this.ctrlDC?.close();
      this.videoDC?.close();
      this.termDC?.close();
      this.pc?.close();
      this.ws?.close();
    } catch {}
    this.ctrlDC = null;
    this.videoDC = null;
    this.termDC = null;
    this.pc = null;
    this.ws = null;
  }
}
