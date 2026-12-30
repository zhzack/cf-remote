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
  codec?: 'auto' | 'h264' | 'av1';
  idle_save?: boolean;
  text_sharp?: boolean;
}

export interface RemoteFileEntry {
  name: string;
  path: string;
  is_dir: boolean;
  size: number;
  mod_time: number;
}

export interface RemoteFileListResult {
  path: string;
  parent: string;
  sep: string;
  is_windows: boolean;
  entries: RemoteFileEntry[];
}

export interface FileTransferProgress {
  reqId: string;
  direction: 'upload' | 'download';
  name: string;
  doneBytes: number;
  totalBytes: number;
  speedMBps: number;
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
  onCursorShape?: (shape: string) => void;
  onPrivacyStatus?: (enabled: boolean, mode: string, error?: string) => void;
  onDisplayModeStatus?: (
    width: number,
    height: number,
    restored: boolean,
    error?: string,
    meta?: { nativeWidth?: number; nativeHeight?: number; screens?: ScreenDesc[] }
  ) => void;
  onPhysicalDisplayInfo?: (info: {
    width: number;
    height: number;
    nativeWidth: number;
    nativeHeight: number;
    screens?: ScreenDesc[];
  }) => void;
  onFilesReady?: (ready: boolean) => void;
  onError?: (msg: string) => void;
}

export type RTCClientCallbacks = RemoteSessionCallbacks;

const FILE_CHUNK_SIZE = 14000;
const FILE_HIGH_WATER = 1.5 * 1024 * 1024;
const FILE_LOW_WATER = 512 * 1024;

type PendingFileOp =
  | {
      kind: 'list';
      resolve: (res: RemoteFileListResult) => void;
      reject: (err: Error) => void;
      timer: number | null;
    }
  | {
      kind: 'mkdir' | 'delete';
      resolve: () => void;
      reject: (err: Error) => void;
      timer: number | null;
    }
  | {
      kind: 'download';
      name: string;
      totalBytes: number;
      doneBytes: number;
      chunks: Uint8Array[];
      startedAt: number;
      lastProgressTs: number;
      onProgress?: (p: FileTransferProgress) => void;
      resolve: (res: { name: string; blob: Blob }) => void;
      reject: (err: Error) => void;
      timer: number | null;
    }
  | {
      kind: 'upload';
      name: string;
      totalBytes: number;
      doneBytes: number;
      startedAt: number;
      abortedError?: string;
      onProgress?: (p: FileTransferProgress) => void;
      resolve: (res: { path: string }) => void;
      reject: (err: Error) => void;
      timer: number | null;
    };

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
  private filesDC: RTCDataChannel | null = null;

  private h264Stream: MediaStream | null = null;
  private av1Stream: MediaStream | null = null;
  private activeVideoStream: MediaStream | null = null;
  private videoTracks = new Map<string, { track: MediaStreamTrack; stream: MediaStream; isAv1: boolean }>();

  private pendingFrames = new Map<number, PendingFrame>();
  private pendingFileOps = new Map<string, PendingFileOp>();
  private fileReqSeq = 0;
  private textEncoder = new TextEncoder();
  private textDecoder = new TextDecoder();

  private frameCounter = 0;
  private dcBytesAcc = 0;
  private dcBytesTotal = 0;
  private lastRtpBytesById = new Map<string, number>();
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
      // Offer 2 recvonly video transceivers so agent can attach both H.264 ('video') and AV1 ('video-av1') tracks
      pc.addTransceiver('video', { direction: 'recvonly' });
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
      if (ev.track.kind === 'audio') {
        const audioStream = ev.streams && ev.streams[0] ? ev.streams[0] : new MediaStream([ev.track]);
        this.cb.onAudioStream?.(audioStream);
        return;
      }

      // Dedicated single-track MediaStream so switching H.264 <-> AV1 cleanly updates <video>.srcObject
      const trackStream = new MediaStream([ev.track]);
      const idHints = `${ev.track.id || ''} ${ev.streams?.[0]?.id || ''} ${ev.transceiver?.mid || ''}`.toLowerCase();
      let hasAv1Codec = false;
      try {
        const codecs = ev.receiver?.getParameters?.()?.codecs || [];
        hasAv1Codec = codecs.some((c) => (c.mimeType || '').toLowerCase().includes('av1'));
      } catch {}

      const isAv1 = idHints.includes('av1') || (hasAv1Codec && this.h264Stream !== null && this.av1Stream === null);
      this.videoTracks.set(ev.track.id, { track: ev.track, stream: trackStream, isAv1 });

      if (isAv1) {
        this.av1Stream = trackStream;
      } else if (!this.h264Stream) {
        this.h264Stream = trackStream;
      } else if (!this.av1Stream) {
        this.av1Stream = trackStream;
        const rec = this.videoTracks.get(ev.track.id);
        if (rec) rec.isAv1 = true;
      }

      ev.track.onunmute = () => {
        const curEngine = (this.currentStats.engine || '').toLowerCase();
        const rec = this.videoTracks.get(ev.track.id);
        const trackIsAv1 = rec ? rec.isAv1 : isAv1;
        if (curEngine.startsWith('av1') && trackIsAv1) {
          this.emitVideoStream(trackStream);
        } else if (curEngine.startsWith('h264') && !trackIsAv1) {
          this.emitVideoStream(trackStream);
        } else if (!this.activeVideoStream) {
          this.emitVideoStream(trackStream);
        }
      };

      this.selectActiveVideoStream(this.currentStats.engine);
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
          this.selectActiveVideoStream(this.currentStats.engine);
          this.emitStats();
        } else if (kind === 'audio_status') {
          this.cb.onAudioStatus?.({
            mode: msg.mode,
            active: msg.active,
            error: msg.error,
            message: msg.message || msg.detail,
          });
        } else if (kind === 'cursor_shape') {
          this.cb.onCursorShape?.(typeof msg.shape === 'string' ? msg.shape : 'default');
        } else if (kind === 'privacy_status') {
          this.cb.onPrivacyStatus?.(
            Boolean(msg.enabled),
            typeof msg.mode === 'string' ? msg.mode : '',
            typeof msg.error === 'string' && msg.error ? msg.error : undefined
          );
        } else if (kind === 'display_mode_status') {
          const screens = Array.isArray(msg.screens) ? (msg.screens as ScreenDesc[]) : undefined;
          if (screens && screens.length > 0) {
            this.cb.onPeerSysInfo?.(screens);
          }
          this.cb.onDisplayModeStatus?.(
            Number(msg.width || 0),
            Number(msg.height || 0),
            Boolean(msg.restored),
            typeof msg.error === 'string' && msg.error ? msg.error : undefined,
            {
              nativeWidth: Number(msg.native_width || 0) || undefined,
              nativeHeight: Number(msg.native_height || 0) || undefined,
              screens,
            }
          );
        } else if (kind === 'screens_update') {
          const screens = Array.isArray(msg.screens) ? (msg.screens as ScreenDesc[]) : undefined;
          if (screens && screens.length > 0) {
            this.cb.onPeerSysInfo?.(screens);
          }
          this.cb.onPhysicalDisplayInfo?.({
            width: Number(msg.width || 0),
            height: Number(msg.height || 0),
            nativeWidth: Number(msg.native_width || 0),
            nativeHeight: Number(msg.native_height || 0),
            screens,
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

    const filesDC = pc.createDataChannel('files', { ordered: true });
    filesDC.binaryType = 'arraybuffer';
    try {
      filesDC.bufferedAmountLowThreshold = FILE_LOW_WATER;
    } catch {}
    this.filesDC = filesDC;
    filesDC.onopen = () => {
      this.cb.onFilesReady?.(true);
    };
    filesDC.onclose = () => {
      this.cb.onFilesReady?.(false);
      this.rejectAllFileOps('文件传输通道已关闭');
    };
    filesDC.onerror = () => {
      this.cb.onFilesReady?.(false);
    };
    filesDC.onmessage = (ev) => {
      if (ev.data instanceof ArrayBuffer) {
        this.handleFileBinary(new Uint8Array(ev.data));
      } else if (typeof ev.data === 'string') {
        this.handleFileText(ev.data);
      }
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
    let bestActiveDelta = -1;
    let activeCodecMime = '';

    if (this.pc && this.pc.connectionState === 'connected') {
      try {
        const stats = await this.pc.getStats();
        const codecsById = new Map<string, string>();
        stats.forEach((r: any) => {
          if (r.type === 'codec' && r.id && r.mimeType) {
            codecsById.set(r.id, String(r.mimeType).toLowerCase());
          }
        });
        stats.forEach((r: any) => {
          if (r.type === 'inbound-rtp' && r.kind === 'video') {
            const br = Number(r.bytesReceived || 0);
            const rid = String(r.id || r.ssrc || 'video');
            const prev = this.lastRtpBytesById.get(rid) || 0;
            const delta = prev > 0 && br >= prev ? br - prev : 0;
            this.lastRtpBytesById.set(rid, br);
            rtpBytesTotal += br;
            rtpBytesDelta += delta;

            const fps = typeof r.framesPerSecond === 'number' ? Math.round(r.framesPerSecond) : 0;
            if (delta > bestActiveDelta || (delta === bestActiveDelta && fps > rtpFps)) {
              bestActiveDelta = delta;
              rtpFps = fps;
              if (r.frameWidth) rtpW = r.frameWidth;
              if (r.frameHeight) rtpH = r.frameHeight;
              if (r.codecId && codecsById.has(r.codecId)) {
                activeCodecMime = codecsById.get(r.codecId) || '';
              }
            }
          }
          if (r.type === 'candidate-pair' && (r.selected || r.nominated) && typeof r.currentRoundTripTime === 'number') {
            this.currentStats.rttMs = Math.max(1, Math.round(r.currentRoundTripTime * 1000));
          }
        });
        if (bestActiveDelta > 0 && activeCodecMime) {
          if (activeCodecMime.includes('av1') && this.av1Stream && this.activeVideoStream !== this.av1Stream) {
            this.emitVideoStream(this.av1Stream);
          } else if (activeCodecMime.includes('h264') && this.h264Stream && this.activeVideoStream !== this.h264Stream) {
            this.emitVideoStream(this.h264Stream);
          }
        }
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

    const eng = (this.currentStats.engine || '').toLowerCase();
    if (eng.startsWith('h264') || eng.startsWith('av1')) {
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

  private emitVideoStream(stream: MediaStream) {
    if (this.activeVideoStream === stream) return;
    this.activeVideoStream = stream;
    this.cb.onVideoStream?.(stream);
  }

  private selectActiveVideoStream(engine: string) {
    const wantAv1 = (engine || '').toLowerCase().startsWith('av1');
    const target = wantAv1 ? this.av1Stream || this.h264Stream : this.h264Stream || this.av1Stream;
    if (target) {
      this.emitVideoStream(target);
    }
  }

  private nextFileReqId(): string {
    this.fileReqSeq += 1;
    return `f${Date.now().toString(36)}_${this.fileReqSeq}`;
  }

  private ensureFilesDC(): RTCDataChannel {
    if (!this.filesDC || this.filesDC.readyState !== 'open') {
      throw new Error('文件通道尚未就绪，请等待连接完成或升级远端 Agent');
    }
    return this.filesDC;
  }

  public isFilesReady(): boolean {
    return Boolean(this.filesDC && this.filesDC.readyState === 'open');
  }

  private rejectAllFileOps(reason: string) {
    const err = new Error(reason);
    for (const [, op] of this.pendingFileOps) {
      if (op.timer !== null) window.clearTimeout(op.timer);
      if (op.kind === 'upload') op.abortedError = reason;
      op.reject(err);
    }
    this.pendingFileOps.clear();
  }

  private resetDownloadTimer(reqId: string, op: Extract<PendingFileOp, { kind: 'download' }>) {
    if (op.timer !== null) window.clearTimeout(op.timer);
    op.timer = window.setTimeout(() => {
      this.pendingFileOps.delete(reqId);
      op.reject(new Error('文件下载超时'));
    }, 60000);
  }

  private handleFileText(raw: string) {
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    const reqId = String(msg.req_id || msg.reqId || '');
    if (!reqId) return;
    const op = this.pendingFileOps.get(reqId);
    if (!op) return;

    const t = String(msg.op || msg.t || msg.type || '');
    const errMsg = typeof msg.error === 'string' && msg.error ? msg.error : '';

    if (t === 'error' || (errMsg && t !== 'dl_start' && t !== 'download_start' && t !== 'download_meta')) {
      if (op.timer !== null) window.clearTimeout(op.timer);
      this.pendingFileOps.delete(reqId);
      const errText = errMsg || '文件操作失败';
      if (op.kind === 'upload') op.abortedError = errText;
      op.reject(new Error(errText));
      return;
    }

    if (op.kind === 'list') {
      if (op.timer !== null) window.clearTimeout(op.timer);
      this.pendingFileOps.delete(reqId);
      if (msg.ok === false) {
        op.reject(new Error(errMsg || '列出目录失败'));
        return;
      }
      const isWin = Boolean(msg.is_windows);
      op.resolve({
        path: String(msg.path || ''),
        parent: String(msg.parent || ''),
        sep: String(msg.sep || (isWin ? '\\' : '/')),
        is_windows: isWin,
        entries: Array.isArray(msg.entries) ? msg.entries : [],
      });
      return;
    }

    if (op.kind === 'mkdir' || op.kind === 'delete') {
      if (op.timer !== null) window.clearTimeout(op.timer);
      this.pendingFileOps.delete(reqId);
      if (msg.ok === false) {
        op.reject(new Error(errMsg || '操作失败'));
        return;
      }
      op.resolve();
      return;
    }

    if (op.kind === 'download') {
      if (t === 'dl_start' || t === 'download_start' || t === 'download_meta') {
        if (errMsg || msg.ok === false) {
          if (op.timer !== null) window.clearTimeout(op.timer);
          this.pendingFileOps.delete(reqId);
          op.reject(new Error(errMsg || '无法读取远端文件'));
          return;
        }
        if (msg.name) op.name = String(msg.name);
        if (typeof msg.size === 'number' && msg.size >= 0) op.totalBytes = msg.size;
        this.resetDownloadTimer(reqId, op);
        op.onProgress?.({
          reqId,
          direction: 'download',
          name: op.name,
          doneBytes: op.doneBytes,
          totalBytes: op.totalBytes,
          speedMBps: 0,
        });
        return;
      }
      if (t === 'dl_end' || t === 'download_end' || t === 'download_done' || t === 'ok') {
        if (op.timer !== null) window.clearTimeout(op.timer);
        this.pendingFileOps.delete(reqId);
        if (errMsg || msg.ok === false) {
          op.reject(new Error(errMsg || '下载失败'));
          return;
        }
        const elapsed = Math.max(0.05, (performance.now() - op.startedAt) / 1000);
        const speedMBps = Number((op.doneBytes / (1024 * 1024) / elapsed).toFixed(2));
        op.onProgress?.({
          reqId,
          direction: 'download',
          name: op.name,
          doneBytes: op.doneBytes,
          totalBytes: op.totalBytes || op.doneBytes,
          speedMBps,
        });
        const blob = new Blob(op.chunks as BlobPart[]);
        op.resolve({ name: op.name, blob });
        return;
      }
      return;
    }

    if (op.kind === 'upload') {
      if (t === 'upload_ready' || t === 'upload_ack') {
        return;
      }
      if (t === 'ul_done' || t === 'upload_done' || t === 'upload_end' || t === 'upload_res' || t === 'ok') {
        if (op.timer !== null) window.clearTimeout(op.timer);
        this.pendingFileOps.delete(reqId);
        if (errMsg || msg.ok === false) {
          op.abortedError = errMsg || '上传失败';
          op.reject(new Error(op.abortedError));
          return;
        }
        op.resolve({ path: String(msg.path || '') });
      }
    }
  }

  private handleFileBinary(buf: Uint8Array) {
    // FL01 frame: [4B "FL01"][1B reqIdLen][reqId UTF-8][chunk <= 14000B]
    if (buf.byteLength < 5) return;
    if (buf[0] !== 0x46 || buf[1] !== 0x4c || buf[2] !== 0x30 || buf[3] !== 0x31) return;
    const reqIdLen = buf[4];
    if (5 + reqIdLen > buf.byteLength) return;
    const reqId = this.textDecoder.decode(buf.subarray(5, 5 + reqIdLen));
    const op = this.pendingFileOps.get(reqId);
    if (!op || op.kind !== 'download') return;

    const payload = buf.slice(5 + reqIdLen);
    op.chunks.push(payload);
    op.doneBytes += payload.byteLength;
    this.resetDownloadTimer(reqId, op);

    const now = performance.now();
    if (now - op.lastProgressTs >= 60 || (op.totalBytes > 0 && op.doneBytes >= op.totalBytes)) {
      op.lastProgressTs = now;
      const elapsed = Math.max(0.05, (now - op.startedAt) / 1000);
      const speedMBps = Number((op.doneBytes / (1024 * 1024) / elapsed).toFixed(2));
      op.onProgress?.({
        reqId,
        direction: 'download',
        name: op.name,
        doneBytes: op.doneBytes,
        totalBytes: op.totalBytes || op.doneBytes,
        speedMBps,
      });
    }
  }

  private waitForFilesDrain(dc: RTCDataChannel): Promise<void> {
    if (dc.bufferedAmount <= FILE_LOW_WATER) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      let done = false;
      let pollTimer: number | null = null;
      const cleanup = () => {
        if (done) return;
        done = true;
        dc.removeEventListener('bufferedamountlow', onLow);
        dc.removeEventListener('close', onClose);
        if (pollTimer !== null) window.clearInterval(pollTimer);
      };
      const onLow = () => {
        if (dc.bufferedAmount <= FILE_LOW_WATER) {
          cleanup();
          resolve();
        }
      };
      const onClose = () => {
        cleanup();
        reject(new Error('文件传输通道已断开'));
      };
      dc.addEventListener('bufferedamountlow', onLow);
      dc.addEventListener('close', onClose);
      pollTimer = window.setInterval(() => {
        if (dc.readyState !== 'open') {
          onClose();
        } else if (dc.bufferedAmount <= FILE_LOW_WATER) {
          cleanup();
          resolve();
        }
      }, 25);
    });
  }

  public listFiles(path?: string): Promise<RemoteFileListResult> {
    const dc = this.ensureFilesDC();
    const reqId = this.nextFileReqId();
    return new Promise<RemoteFileListResult>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pendingFileOps.delete(reqId);
        reject(new Error('读取目录超时'));
      }, 30000);
      this.pendingFileOps.set(reqId, { kind: 'list', resolve, reject, timer });
      try {
        dc.send(JSON.stringify({ op: 'list', req_id: reqId, path: path || '' }));
      } catch (e: any) {
        window.clearTimeout(timer);
        this.pendingFileOps.delete(reqId);
        reject(new Error(e?.message || '发送目录请求失败'));
      }
    });
  }

  public mkdir(path: string): Promise<void> {
    const dc = this.ensureFilesDC();
    const reqId = this.nextFileReqId();
    return new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pendingFileOps.delete(reqId);
        reject(new Error('新建文件夹超时'));
      }, 20000);
      this.pendingFileOps.set(reqId, { kind: 'mkdir', resolve, reject, timer });
      try {
        dc.send(JSON.stringify({ op: 'mkdir', req_id: reqId, path }));
      } catch (e: any) {
        window.clearTimeout(timer);
        this.pendingFileOps.delete(reqId);
        reject(new Error(e?.message || '发送新建文件夹请求失败'));
      }
    });
  }

  public deleteFile(path: string): Promise<void> {
    const dc = this.ensureFilesDC();
    const reqId = this.nextFileReqId();
    return new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pendingFileOps.delete(reqId);
        reject(new Error('删除文件超时'));
      }, 25000);
      this.pendingFileOps.set(reqId, { kind: 'delete', resolve, reject, timer });
      try {
        dc.send(JSON.stringify({ op: 'delete', req_id: reqId, path }));
      } catch (e: any) {
        window.clearTimeout(timer);
        this.pendingFileOps.delete(reqId);
        reject(new Error(e?.message || '发送删除请求失败'));
      }
    });
  }

  public downloadFile(
    path: string,
    onProgress?: (p: FileTransferProgress) => void
  ): Promise<{ name: string; blob: Blob }> {
    const dc = this.ensureFilesDC();
    const reqId = this.nextFileReqId();
    const fallbackName = path.split(/[\\/]/).filter(Boolean).pop() || 'download';
    return new Promise<{ name: string; blob: Blob }>((resolve, reject) => {
      const op: Extract<PendingFileOp, { kind: 'download' }> = {
        kind: 'download',
        name: fallbackName,
        totalBytes: 0,
        doneBytes: 0,
        chunks: [],
        startedAt: performance.now(),
        lastProgressTs: 0,
        onProgress,
        resolve,
        reject,
        timer: null,
      };
      this.pendingFileOps.set(reqId, op);
      this.resetDownloadTimer(reqId, op);
      try {
        dc.send(JSON.stringify({ op: 'download', req_id: reqId, path }));
      } catch (e: any) {
        if (op.timer !== null) window.clearTimeout(op.timer);
        this.pendingFileOps.delete(reqId);
        reject(new Error(e?.message || '发送下载请求失败'));
      }
    });
  }

  public async uploadFile(
    file: File,
    dir?: string,
    onProgress?: (p: FileTransferProgress) => void
  ): Promise<{ path: string }> {
    const dc = this.ensureFilesDC();
    const reqId = this.nextFileReqId();
    const reqIdBytes = this.textEncoder.encode(reqId);
    if (reqIdBytes.length > 255) {
      throw new Error('reqId 过长');
    }

    let resolveOp!: (res: { path: string }) => void;
    let rejectOp!: (err: Error) => void;
    const completionPromise = new Promise<{ path: string }>((resolve, reject) => {
      resolveOp = resolve;
      rejectOp = reject;
    });
    // Prevent UnhandledPromiseRejection if aborted/closed while upload loop is still draining chunks
    completionPromise.catch(() => {});

    const op: Extract<PendingFileOp, { kind: 'upload' }> = {
      kind: 'upload',
      name: file.name,
      totalBytes: file.size,
      doneBytes: 0,
      startedAt: performance.now(),
      onProgress,
      resolve: resolveOp,
      reject: rejectOp,
      timer: null,
    };
    this.pendingFileOps.set(reqId, op);

    try {
      dc.send(
        JSON.stringify({
          op: 'ul_start',
          req_id: reqId,
          dir: dir || '',
          name: file.name,
          size: file.size,
        })
      );

      onProgress?.({
        reqId,
        direction: 'upload',
        name: file.name,
        doneBytes: 0,
        totalBytes: file.size,
        speedMBps: 0,
      });

      let offset = 0;
      let lastProgressTs = 0;
      while (offset < file.size) {
        if (op.abortedError) {
          throw new Error(op.abortedError);
        }
        if (this.closed || dc.readyState !== 'open') {
          throw new Error('文件通道已断开，上传中断');
        }
        if (dc.bufferedAmount > FILE_HIGH_WATER) {
          await this.waitForFilesDrain(dc);
          if (op.abortedError) {
            throw new Error(op.abortedError);
          }
          if (this.closed || dc.readyState !== 'open') {
            throw new Error('文件通道已断开，上传中断');
          }
        }

        const end = Math.min(file.size, offset + FILE_CHUNK_SIZE);
        const chunkData = new Uint8Array(await file.slice(offset, end).arrayBuffer());
        const frame = new Uint8Array(5 + reqIdBytes.length + chunkData.byteLength);
        frame[0] = 0x46; // 'F'
        frame[1] = 0x4c; // 'L'
        frame[2] = 0x30; // '0'
        frame[3] = 0x31; // '1'
        frame[4] = reqIdBytes.length;
        frame.set(reqIdBytes, 5);
        frame.set(chunkData, 5 + reqIdBytes.length);

        dc.send(frame);
        offset = end;
        op.doneBytes = offset;

        const now = performance.now();
        if (now - lastProgressTs >= 60 || offset >= file.size) {
          lastProgressTs = now;
          const elapsed = Math.max(0.05, (now - op.startedAt) / 1000);
          const speedMBps = Number((offset / (1024 * 1024) / elapsed).toFixed(2));
          onProgress?.({
            reqId,
            direction: 'upload',
            name: file.name,
            doneBytes: offset,
            totalBytes: file.size,
            speedMBps,
          });
        }
      }

      if (op.abortedError) {
        throw new Error(op.abortedError);
      }

      dc.send(JSON.stringify({ op: 'ul_end', req_id: reqId, size: file.size }));
      op.timer = window.setTimeout(() => {
        this.pendingFileOps.delete(reqId);
        op.reject(new Error('等待远端写入确认超时'));
      }, 60000);

      return await completionPromise;
    } catch (err: any) {
      if (op.timer !== null) window.clearTimeout(op.timer);
      this.pendingFileOps.delete(reqId);
      try {
        if (dc.readyState === 'open') {
          dc.send(JSON.stringify({ op: 'ul_abort', req_id: reqId }));
        }
      } catch {}
      throw err instanceof Error ? err : new Error(String(err || '上传失败'));
    }
  }

  public updateVideoConfig(cfg: VideoQualityPreset) {
    const paused = Boolean(cfg.paused);
    this.sendControl({
      t: 'video_cfg',
      type: 'video_config',
      ...cfg,
      codec: cfg.codec ?? 'auto',
      idle_save: cfg.idle_save,
      text_sharp: cfg.text_sharp,
      enabled: paused ? false : cfg.enabled,
      paused,
    });
  }

  public sendPrivacyMode(enabled: boolean) {
    this.sendControl({
      t: 'privacy_mode',
      enabled,
    });
  }

  public sendDisplayMode(opts: { display?: number; width?: number; height?: number; restore?: boolean }) {
    this.sendControl({
      t: 'display_mode',
      ...opts,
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
    this.rejectAllFileOps('会话已关闭');
    try {
      this.ctrlDC?.close();
      this.videoDC?.close();
      this.termDC?.close();
      this.filesDC?.close();
      this.pc?.close();
      this.ws?.close();
    } catch {}
    this.ctrlDC = null;
    this.videoDC = null;
    this.termDC = null;
    this.filesDC = null;
    this.h264Stream = null;
    this.av1Stream = null;
    this.activeVideoStream = null;
    this.videoTracks.clear();
    this.lastRtpBytesById.clear();
    this.pc = null;
    this.ws = null;
  }
}
