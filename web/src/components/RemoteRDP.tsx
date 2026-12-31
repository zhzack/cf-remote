import React, { useEffect, useRef, useState, useCallback } from 'react';
import {
  ArrowLeft,
  Maximize2,
  Minimize2,
  Unlock,
  Crosshair,
  Sliders,
  KeyRound,
  RefreshCw,
  Clipboard,
  Send,
  X,
  Monitor,
  Zap,
  Wifi,
  Eye,
  EyeOff,
  Trash2,
  Shield,
  Volume2,
  VolumeX,
} from 'lucide-react';
// @ts-ignore - guacamole-common-js ESM default export
import Guacamole from 'guacamole-common-js';
import { WebRDPTicketResponse } from '../types';
import { fetchApi } from '../api';
import { loadReleaseHotkey, matchesReleaseHotkey, lockBrowserKeyboard, unlockBrowserKeyboard } from '../lib/hotkeys';

interface Props {
  ticket: WebRDPTicketResponse;
  onChangePort: (port: number) => void;
  onExit: () => void;
}

type RdpRoute = 'connecting' | 'webrtc-direct' | 'wss';
type RdpSecurity = 'any' | 'nla' | 'tls' | 'rdp';

interface RDPPrefs {
  displayFit: 'fit' | 'fill' | 'actual';
  transportMode: 'auto' | 'rtc' | 'wss';
  autoResize: boolean;
  maxHeight: 0 | 720 | 1080 | 1440;
  colorDepth: 24 | 16;
  security: RdpSecurity;
  enableAudio: boolean;
}

interface RDPCreds {
  username: string;
  password: string;
  domain: string;
  security: RdpSecurity;
}

const RDP_PREFS_KEY = 'cf_remote_rdp_prefs_v1';

function loadRDPPrefs(): RDPPrefs {
  try {
    const raw = localStorage.getItem(RDP_PREFS_KEY);
    if (raw) {
      const p = JSON.parse(raw);
      return {
        displayFit: p.displayFit === 'fill' || p.displayFit === 'actual' ? p.displayFit : 'fit',
        transportMode: p.transportMode === 'rtc' || p.transportMode === 'wss' ? p.transportMode : 'auto',
        autoResize: p.autoResize !== false,
        maxHeight: p.maxHeight === 720 || p.maxHeight === 1080 || p.maxHeight === 1440 ? p.maxHeight : 0,
        colorDepth: p.colorDepth === 16 ? 16 : 24,
        security:
          p.security === 'nla' || p.security === 'tls' || p.security === 'rdp' ? p.security : 'any',
        enableAudio: p.enableAudio !== false,
      };
    }
  } catch {}
  return {
    displayFit: 'fit',
    transportMode: 'auto',
    autoResize: true,
    maxHeight: 0,
    colorDepth: 24,
    security: 'any',
    enableAudio: true,
  };
}

function clampResolution(w: number, h: number, maxHeight: 0 | 720 | 1080 | 1440 = 0): { width: number; height: number } {
  let cw = Math.max(800, Math.min(2560, Math.floor(w)));
  let ch = Math.max(600, Math.min(1600, Math.floor(h)));
  if (maxHeight > 0 && ch > maxHeight) {
    const ratio = maxHeight / ch;
    ch = maxHeight;
    cw = Math.max(800, Math.floor(cw * ratio));
  }
  cw = cw - (cw % 2);
  ch = ch - (ch % 2);
  return { width: cw, height: ch };
}

function sendChunkedString(sendFn: (chunk: string) => void, data: string, maxChars = 12000) {
  if (data.length <= maxChars) {
    sendFn(data);
    return;
  }
  for (let i = 0; i < data.length; i += maxChars) {
    sendFn(data.slice(i, i + maxChars));
  }
}

interface DualTunnelOptions {
  offerUrl: string;
  wsUrl: string;
  iceServers: RTCIceServer[];
  port: number;
  creds: RDPCreds;
  width: number;
  height: number;
  dpi: number;
  colorDepth: 24 | 16;
  enableAudio: boolean;
  transportMode: 'auto' | 'rtc' | 'wss';
  onRoute: (route: RdpRoute, msg?: string) => void;
  onRxBytes: (bytes: number) => void;
  onRttMs: (rttMs: number) => void;
}

/**
 * Custom Guacamole.Tunnel with Dual-Transport:
 * 1) Primary: Direct WebRTC UDP DataChannel ("guac") straight to domestic ECS guacd (~23ms!)
 * 2) Automatic fallback: WSS /ws/web-rdp?token=... (when corporate firewalls block UDP)
 */
function createDualTransportGuacTunnel(opts: DualTunnelOptions): any {
  const tunnel = new Guacamole.Tunnel();
  const parser = new Guacamole.Parser();

  let pc: RTCPeerConnection | null = null;
  let dc: RTCDataChannel | null = null;
  let ws: WebSocket | null = null;
  let statsTimer: number | null = null;
  let closed = false;
  let hasReceivedInstruction = false;

  const cleanupTransports = () => {
    if (statsTimer !== null) {
      window.clearInterval(statsTimer);
      statsTimer = null;
    }
    if (dc) {
      try {
        dc.onopen = null;
        dc.onmessage = null;
        dc.onclose = null;
        dc.onerror = null;
        dc.close();
      } catch {}
      dc = null;
    }
    if (pc) {
      try {
        pc.onconnectionstatechange = null;
        pc.oniceconnectionstatechange = null;
        pc.close();
      } catch {}
      pc = null;
    }
    if (ws) {
      try {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onclose = null;
        ws.onerror = null;
        ws.close();
      } catch {}
      ws = null;
    }
  };

  const failTunnel = (code: number, message: string) => {
    if (closed) return;
    closed = true;
    cleanupTransports();
    if (tunnel.onerror) {
      tunnel.onerror(new Guacamole.Status(code, message));
    }
    tunnel.setState(Guacamole.Tunnel.State.CLOSED);
  };

  parser.oninstruction = (opcode: string, args: string[]) => {
    if (closed) return;
    hasReceivedInstruction = true;
    if (tunnel.uuid === null) {
      if (opcode === Guacamole.Tunnel.INTERNAL_DATA_OPCODE && args.length === 1) {
        tunnel.setUUID(args[0]);
      }
      tunnel.setState(Guacamole.Tunnel.State.OPEN);
    }
    if (opcode !== Guacamole.Tunnel.INTERNAL_DATA_OPCODE && tunnel.oninstruction) {
      tunnel.oninstruction(opcode, args);
    }
  };

  const feedIncomingText = (text: string) => {
    if (closed || !text) return;
    opts.onRxBytes(text.length);
    try {
      parser.receive(text);
    } catch (e: any) {
      failTunnel(Guacamole.Status.Code.SERVER_ERROR, e?.message || 'Guacamole 协议解析异常');
    }
  };

  const connectViaWSS = () => {
    if (closed) return;
    opts.onRoute('wss', '正在通过加密 WSS 隧道连接 RDP...');
    const socket = new WebSocket(opts.wsUrl);
    ws = socket;

    socket.onopen = () => {
      if (closed) {
        socket.close();
        return;
      }
      // Send RDP handshake config as first JSON frame (credentials never in URL!)
      socket.send(
        JSON.stringify({
          username: opts.creds.username,
          password: opts.creds.password,
          domain: opts.creds.domain,
          width: opts.width,
          height: opts.height,
          dpi: opts.dpi,
          security: opts.creds.security,
          color_depth: opts.colorDepth,
          enable_audio: opts.enableAudio,
        })
      );
      opts.onRoute('wss');
      tunnel.setState(Guacamole.Tunnel.State.OPEN);
    };

    socket.onmessage = (ev: MessageEvent) => {
      if (typeof ev.data === 'string') {
        feedIncomingText(ev.data);
      } else if (ev.data instanceof Blob) {
        ev.data.text().then(feedIncomingText).catch(() => {});
      }
    };

    socket.onerror = () => {
      if (!closed) {
        failTunnel(Guacamole.Status.Code.UPSTREAM_ERROR, 'WSS RDP 隧道连接失败');
      }
    };

    socket.onclose = (ev: CloseEvent) => {
      if (closed) return;
      if (ev.code === 1000 && hasReceivedInstruction) {
        closed = true;
        cleanupTransports();
        tunnel.setState(Guacamole.Tunnel.State.CLOSED);
      } else {
        failTunnel(
          Guacamole.Status.Code.UPSTREAM_NOT_FOUND,
          ev.reason || `RDP 会话已关闭 (code=${ev.code})`
        );
      }
    };
  };

  const connectViaWebRTC = async (): Promise<boolean> => {
    if (closed) return false;
    opts.onRoute('connecting', '正在建立 23ms WebRTC 直连 UDP 通道...');

    const peer = new RTCPeerConnection({
      iceServers: opts.iceServers && opts.iceServers.length > 0 ? opts.iceServers : [],
    });
    pc = peer;

    const channel = peer.createDataChannel('guac', { ordered: true });
    dc = channel;

    const openPromise = new Promise<void>((resolve, reject) => {
      const timeout = window.setTimeout(() => {
        reject(new Error('WebRTC UDP 通道握手超时'));
      }, 8500);

      channel.onopen = () => {
        window.clearTimeout(timeout);
        resolve();
      };
      channel.onerror = () => {
        window.clearTimeout(timeout);
        reject(new Error('WebRTC DataChannel 错误'));
      };
      peer.oniceconnectionstatechange = () => {
        if (peer.iceConnectionState === 'failed') {
          window.clearTimeout(timeout);
          reject(new Error('WebRTC ICE 直连失败（UDP 可能受限）'));
        }
      };
    });

    const offer = await peer.createOffer();
    await peer.setLocalDescription(offer);

    // Wait briefly for host/srflx candidates (capped at 1200ms for snappy UX)
    await new Promise<void>((resolve) => {
      if (peer.iceGatheringState === 'complete') {
        resolve();
        return;
      }
      const t = window.setTimeout(resolve, 1200);
      peer.onicegatheringstatechange = () => {
        if (peer.iceGatheringState === 'complete') {
          window.clearTimeout(t);
          resolve();
        }
      };
    });

    if (closed) return false;

    const resp = await fetchApi<{ ok?: boolean; answer?: RTCSessionDescriptionInit; error?: string }>(
      opts.offerUrl,
      {
        method: 'POST',
        body: JSON.stringify({
          offer: peer.localDescription,
          port: opts.port,
          username: opts.creds.username,
          password: opts.creds.password,
          domain: opts.creds.domain,
          width: opts.width,
          height: opts.height,
          dpi: opts.dpi,
          security: opts.creds.security,
          color_depth: opts.colorDepth,
          enable_audio: opts.enableAudio,
        }),
      }
    );

    if (!resp?.answer) {
      throw new Error(resp?.error || 'ECS 未返回 WebRTC Answer');
    }
    if (closed) return false;

    await peer.setRemoteDescription(new RTCSessionDescription(resp.answer));
    await openPromise;
    if (closed) return false;

    // Connected over direct WebRTC UDP!
    opts.onRoute('webrtc-direct');
    tunnel.setState(Guacamole.Tunnel.State.OPEN);

    channel.onmessage = (ev: MessageEvent) => {
      if (typeof ev.data === 'string') {
        feedIncomingText(ev.data);
      } else if (ev.data instanceof ArrayBuffer) {
        feedIncomingText(new TextDecoder().decode(ev.data));
      }
    };

    channel.onclose = () => {
      if (closed) return;
      if (hasReceivedInstruction) {
        closed = true;
        cleanupTransports();
        tunnel.setState(Guacamole.Tunnel.State.CLOSED);
      } else {
        failTunnel(Guacamole.Status.Code.UPSTREAM_NOT_FOUND, 'RDP 连接已断开，请检查账号密码或目标机 3389 状态');
      }
    };

    peer.onconnectionstatechange = () => {
      if (closed) return;
      if (peer.connectionState === 'failed' || peer.connectionState === 'closed') {
        failTunnel(Guacamole.Status.Code.UPSTREAM_NOT_FOUND, 'WebRTC 直连中断');
      }
    };

    // Poll real WebRTC UDP RTT every 1.2s
    statsTimer = window.setInterval(async () => {
      if (!pc || closed) return;
      try {
        const stats = await pc.getStats();
        let rttMs = 0;
        stats.forEach((r: any) => {
          if (r.type === 'candidate-pair' && (r.state === 'succeeded' || r.nominated)) {
            if (typeof r.currentRoundTripTime === 'number' && r.currentRoundTripTime > 0) {
              rttMs = Math.round(r.currentRoundTripTime * 1000);
            }
          }
        });
        if (rttMs > 0) opts.onRttMs(rttMs);
      } catch {}
    }, 1200);

    return true;
  };

  tunnel.connect = () => {
    closed = false;
    hasReceivedInstruction = false;
    tunnel.setState(Guacamole.Tunnel.State.CONNECTING);

    if (opts.transportMode === 'wss') {
      connectViaWSS();
      return;
    }

    connectViaWebRTC().catch((err: any) => {
      if (closed) return;
      cleanupTransports();
      if (opts.transportMode === 'auto') {
        console.warn('[WebRDP] WebRTC UDP failed, falling back to WSS:', err?.message || err);
        connectViaWSS();
      } else {
        failTunnel(Guacamole.Status.Code.UPSTREAM_ERROR, err?.message || 'WebRTC 直连失败');
      }
    });
  };

  tunnel.sendMessage = function () {
    if (closed || !tunnel.isConnected() || !arguments.length) return;
    const msg: string = Guacamole.Parser.toInstruction(arguments);
    if (dc && dc.readyState === 'open') {
      sendChunkedString((chunk) => dc?.send(chunk), msg, 12000);
    } else if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(msg);
    }
  };

  tunnel.disconnect = () => {
    if (closed) return;
    closed = true;
    cleanupTransports();
    tunnel.setState(Guacamole.Tunnel.State.CLOSED);
  };

  return tunnel;
}

export const RemoteRDP: React.FC<Props> = ({ ticket, onChangePort, onExit }) => {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const displayWrapRef = useRef<HTMLDivElement | null>(null);
  const clientRef = useRef<any>(null);
  const tunnelRef = useRef<any>(null);

  const initialPrefs = useRef<RDPPrefs>(loadRDPPrefs()).current;

  const [status, setStatus] = useState<'loading-creds' | 'need-creds' | 'connecting' | 'connected' | 'disconnected' | 'error'>('loading-creds');
  const [statusMsg, setStatusMsg] = useState('正在读取云端加密 RDP 凭据...');
  const [route, setRoute] = useState<RdpRoute>('connecting');
  const [rdpStats, setRdpStats] = useState<{ rttMs: number; rxMbps: number; totalMB: number }>({
    rttMs: 0,
    rxMbps: 0,
    totalMB: 0,
  });

  // Credentials state (D1 AES-256-GCM synced)
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [domain, setDomain] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [saveToCloud, setSaveToCloud] = useState(true);
  const [hasSavedCreds, setHasSavedCreds] = useState(false);
  const [activeCreds, setActiveCreds] = useState<RDPCreds | null>(null);

  // Preferences & HUD controls
  const [displayFit, setDisplayFit] = useState<'fit' | 'fill' | 'actual'>(initialPrefs.displayFit);
  const [transportMode, setTransportMode] = useState<'auto' | 'rtc' | 'wss'>(initialPrefs.transportMode);
  const [autoResize, setAutoResize] = useState<boolean>(initialPrefs.autoResize);
  const [maxHeight, setMaxHeight] = useState<0 | 720 | 1080 | 1440>(initialPrefs.maxHeight);
  const maxHeightRef = useRef<0 | 720 | 1080 | 1440>(maxHeight);
  maxHeightRef.current = maxHeight;
  const [colorDepth, setColorDepth] = useState<24 | 16>(initialPrefs.colorDepth);
  const [security, setSecurity] = useState<RdpSecurity>(initialPrefs.security);
  const [enableAudio, setEnableAudio] = useState<boolean>(initialPrefs.enableAudio);
  const [viewOnly, setViewOnly] = useState(false);
  const viewOnlyRef = useRef(false);
  viewOnlyRef.current = viewOnly;

  const [hudVisible, setHudVisible] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showClipboard, setShowClipboard] = useState(false);
  const [clipText, setClipText] = useState('');
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [portInput, setPortInput] = useState(ticket.port || 3389);
  const [reconnectSeq, setReconnectSeq] = useState(0);
  const [remoteSize, setRemoteSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });

  // Persist prefs
  useEffect(() => {
    try {
      localStorage.setItem(
        RDP_PREFS_KEY,
        JSON.stringify({
          displayFit,
          transportMode,
          autoResize,
          maxHeight,
          colorDepth,
          security,
          enableAudio,
        })
      );
    } catch {}
  }, [displayFit, transportMode, autoResize, maxHeight, colorDepth, security, enableAudio]);

  const unlockBrowserAudio = useCallback(() => {
    try {
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      if (AudioCtx) {
        const ctx = new AudioCtx();
        if (ctx.state === 'suspended') {
          ctx.resume().catch(() => {});
        }
        window.setTimeout(() => ctx.close().catch(() => {}), 300);
      }
      const guacCtx = (Guacamole as any)?.AudioContextFactory?.getAudioContext?.();
      if (guacCtx && guacCtx.state === 'suspended') {
        guacCtx.resume().catch(() => {});
      }
    } catch {}
  }, []);

  const handleToggleAudio = () => {
    unlockBrowserAudio();
    setEnableAudio((prev) => !prev);
  };

  // Fit Guacamole display scale to stage container
  const updateDisplayScale = useCallback(() => {
    const client = clientRef.current;
    const stage = stageRef.current;
    if (!client || !stage) return;
    const display = client.getDisplay();
    const dw = display.getWidth();
    const dh = display.getHeight();
    if (!dw || !dh) return;
    const sw = stage.clientWidth;
    const sh = stage.clientHeight;
    if (!sw || !sh) return;

    let scale = 1;
    if (displayFit === 'fit') {
      scale = Math.min(sw / dw, sh / dh);
    } else if (displayFit === 'fill') {
      scale = Math.max(sw / dw, sh / dh);
    } else {
      scale = 1;
    }
    if (scale > 0 && Number.isFinite(scale)) {
      display.scale(scale);
    }
  }, [displayFit]);

  useEffect(() => {
    updateDisplayScale();
  }, [updateDisplayScale]);

  // Load saved RDP credentials from D1 encrypted vault on mount
  useEffect(() => {
    let cancelled = false;
    setStatus('loading-creds');
    setStatusMsg('正在读取云端加密 RDP 凭据...');
    fetchApi<{ rdp?: { username?: string; password?: string; domain?: string; security?: RdpSecurity } | null }>(
      `/api/devices/${ticket.device.id}/credentials`
    )
      .then((res) => {
        if (cancelled) return;
        const saved = res?.rdp;
        if (saved && saved.username && saved.password) {
          const sec =
            saved.security === 'nla' || saved.security === 'tls' || saved.security === 'rdp'
              ? saved.security
              : security;
          setUsername(saved.username);
          setPassword(saved.password);
          setDomain(saved.domain || '');
          setSecurity(sec);
          setHasSavedCreds(true);
          setActiveCreds({
            username: saved.username,
            password: saved.password,
            domain: saved.domain || '',
            security: sec,
          });
        } else {
          if (saved?.username) setUsername(saved.username);
          if (saved?.domain) setDomain(saved.domain);
          setHasSavedCreds(false);
          setStatus('need-creds');
          setStatusMsg('请输入目标系统的远程桌面登录账号与密码');
        }
      })
      .catch(() => {
        if (cancelled) return;
        setStatus('need-creds');
        setStatusMsg('请输入目标系统的远程桌面登录账号与密码');
      });
    return () => {
      cancelled = true;
    };
  }, [ticket.device.id]);

  // Global hotkeys: custom release hotkey (default Ctrl+Alt+Q) & Ctrl+Alt+H (toggle floating HUD)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const hk = loadReleaseHotkey();
      if (matchesReleaseHotkey(e, hk)) {
        e.preventDefault();
        e.stopPropagation();
        setViewOnly((prev) => {
          const next = !prev;
          if (next) {
            unlockBrowserKeyboard();
            if (document.fullscreenElement) {
              document.exitFullscreen().catch(() => {});
              setIsFullscreen(false);
            }
          }
          return next;
        });
      } else if (e.ctrlKey && e.altKey && (e.code === 'KeyH' || e.key.toLowerCase() === 'h')) {
        e.preventDefault();
        e.stopPropagation();
        setHudVisible((v) => !v);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, []);

  useEffect(() => {
    const onFsChange = () => {
      const fs = Boolean(document.fullscreenElement);
      setIsFullscreen(fs);
      if (fs) lockBrowserKeyboard();
      else unlockBrowserKeyboard();
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange);
      unlockBrowserKeyboard();
    };
  }, []);

  // Main Guacamole RDP connection lifecycle
  useEffect(() => {
    if (!activeCreds || !displayWrapRef.current || !stageRef.current) return;
    let cancelled = false;

    const stage = stageRef.current;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const initialRes = clampResolution(
      (stage.clientWidth || window.innerWidth) * (dpr > 1.25 ? 1.25 : 1),
      (stage.clientHeight || window.innerHeight) * (dpr > 1.25 ? 1.25 : 1),
      maxHeightRef.current
    );

    setStatus('connecting');
    setRoute('connecting');
    setStatusMsg(`正在连接 ${ticket.device.name} 网页 RDP (:${ticket.port})...`);

    let rxWindowBytes = 0;
    let totalBytes = 0;
    let latestRtt = 0;
    let lastTick = performance.now();

    const statsTicker = window.setInterval(() => {
      const now = performance.now();
      const dt = Math.max(0.2, (now - lastTick) / 1000);
      lastTick = now;
      const mbps = (rxWindowBytes * 8) / (dt * 1_000_000);
      rxWindowBytes = 0;
      setRdpStats({
        rttMs: latestRtt,
        rxMbps: Math.round(mbps * 10) / 10,
        totalMB: Math.round((totalBytes / (1024 * 1024)) * 10) / 10,
      });
    }, 1000);

    const tunnel = createDualTransportGuacTunnel({
      offerUrl: ticket.offer_url,
      wsUrl: ticket.ws_url,
      iceServers: ticket.ice_servers,
      port: ticket.port,
      creds: activeCreds,
      width: initialRes.width,
      height: initialRes.height,
      dpi: Math.round(96 * (dpr > 1.25 ? 1.25 : 1)),
      colorDepth,
      enableAudio,
      transportMode,
      onRoute: (r, msg) => {
        if (cancelled) return;
        setRoute(r);
        if (msg) setStatusMsg(msg);
      },
      onRxBytes: (b) => {
        rxWindowBytes += b;
        totalBytes += b;
      },
      onRttMs: (rtt) => {
        latestRtt = rtt;
      },
    });
    tunnelRef.current = tunnel;

    const client = new Guacamole.Client(tunnel);
    clientRef.current = client;

    // Mount Guacamole display element
    const display = client.getDisplay();
    const displayEl: HTMLElement = display.getElement();
    displayEl.style.cursor = 'none';
    displayWrapRef.current.innerHTML = '';
    displayWrapRef.current.appendChild(displayEl);

    display.onresize = (w: number, h: number) => {
      if (cancelled) return;
      setRemoteSize({ w, h });
      updateDisplayScale();
    };

    client.onstatechange = (state: number) => {
      if (cancelled) return;
      // Guacamole.Client.State: 0=IDLE, 1=CONNECTING, 2=WAITING, 3=CONNECTED, 4=DISCONNECTING, 5=DISCONNECTED
      if (state === 1) {
        setStatus('connecting');
        setStatusMsg('正在建立加密传输通道...');
      } else if (state === 2) {
        setStatus('connecting');
        setStatusMsg(`正在与 ${ticket.device.name} 进行 RDP 身份认证与画面初始化...`);
      } else if (state === 3) {
        setStatus('connected');
        setStatusMsg('已连接');
        setHudVisible(false);
        updateDisplayScale();
      } else if (state === 5) {
        setStatus((prev) => (prev === 'error' || prev === 'need-creds' ? prev : 'disconnected'));
        setStatusMsg('RDP 会话已断开');
      }
    };

    client.onerror = (guacErr: any) => {
      if (cancelled) return;
      const code = guacErr?.code || 0;
      const msg = guacErr?.message || '';
      // Guacamole auth / upstream errors (e.g., 519=UPSTREAM_NOT_FOUND, 521=UPSTREAM_UNAVAILABLE, 769=UNAUTHORIZED)
      let readable = msg || `RDP 连接错误 (code=${code})`;
      if (code === 769 || code === 771 || /auth|credential|login|security/i.test(msg)) {
        readable = 'RDP 身份验证失败，请检查用户名、密码或尝试切换安全模式 (NLA/TLS/Any)';
      } else if (code === 519) {
        readable = '无法连接到目标 RDP 服务，请确认目标设备已开启远程桌面 (:3389) 且凭据正确';
      }
      setStatus('error');
      setStatusMsg(readable);
    };

    // Sync remote clipboard -> local clipboard
    client.onclipboard = (stream: any, mimetype: string) => {
      if (!mimetype || !mimetype.startsWith('text/')) return;
      const reader = new Guacamole.StringReader(stream);
      let data = '';
      reader.ontext = (chunk: string) => {
        data += chunk;
      };
      reader.onend = () => {
        setClipText(data);
        if (navigator.clipboard && document.hasFocus()) {
          navigator.clipboard.writeText(data).catch(() => {});
        }
      };
    };

    // Mouse & Touch input bound to Guacamole display element
    const mouse = new Guacamole.Mouse(displayEl);
    const sendMouse = (mouseState: any) => {
      if (viewOnlyRef.current) return;
      client.sendMouseState(mouseState, true);
    };
    mouse.onmousedown = sendMouse;
    mouse.onmouseup = sendMouse;
    mouse.onmousemove = sendMouse;

    // Keyboard input bound to window (paused when viewOnly or typing inside input/textarea/modals)
    const keyboard = new Guacamole.Keyboard(document);
    keyboard.onkeydown = (keysym: number) => {
      if (viewOnlyRef.current) return true;
      const activeTag = (document.activeElement?.tagName || '').toLowerCase();
      if (activeTag === 'input' || activeTag === 'textarea' || activeTag === 'select') {
        return true;
      }
      client.sendKeyEvent(1, keysym);
      return false;
    };
    keyboard.onkeyup = (keysym: number) => {
      if (viewOnlyRef.current) return;
      const activeTag = (document.activeElement?.tagName || '').toLowerCase();
      if (activeTag === 'input' || activeTag === 'textarea' || activeTag === 'select') {
        return;
      }
      client.sendKeyEvent(0, keysym);
    };

    // Window / stage ResizeObserver for smooth scaling + debounced dynamic RDP resolution update
    let resizeDebounce: number | null = null;
    const ro = new ResizeObserver(() => {
      updateDisplayScale();
      if (autoResize && stageRef.current && clientRef.current) {
        if (resizeDebounce !== null) window.clearTimeout(resizeDebounce);
        resizeDebounce = window.setTimeout(() => {
          if (!stageRef.current || !clientRef.current) return;
          const next = clampResolution(stageRef.current.clientWidth, stageRef.current.clientHeight, maxHeightRef.current);
          try {
            clientRef.current.sendSize(next.width, next.height);
          } catch {}
        }, 420);
      }
    });
    ro.observe(stage);

    // Prevent context menu on remote canvas so right-click goes to Windows/Ubuntu
    const preventCtx = (e: MouseEvent) => e.preventDefault();
    displayEl.addEventListener('contextmenu', preventCtx);

    // Kick off connection
    try {
      client.connect('');
    } catch (e: any) {
      setStatus('error');
      setStatusMsg(e?.message || '启动 RDP 客户端失败');
    }

    return () => {
      cancelled = true;
      window.clearInterval(statsTicker);
      if (resizeDebounce !== null) window.clearTimeout(resizeDebounce);
      ro.disconnect();
      displayEl.removeEventListener('contextmenu', preventCtx);
      keyboard.onkeydown = null;
      keyboard.onkeyup = null;
      keyboard.reset();
      mouse.onmousedown = null;
      mouse.onmouseup = null;
      mouse.onmousemove = null;
      try {
        client.disconnect();
      } catch {}
      try {
        tunnel.disconnect();
      } catch {}
      clientRef.current = null;
      tunnelRef.current = null;
    };
  }, [activeCreds, ticket.offer_url, ticket.ws_url, ticket.port, transportMode, colorDepth, enableAudio, reconnectSeq, autoResize, updateDisplayScale]);

  const handleSubmitCreds = async (e: React.FormEvent) => {
    e.preventDefault();
    unlockBrowserAudio();
    const u = username.trim();
    const p = password;
    const d = domain.trim();
    if (!u || !p) return;

    if (saveToCloud) {
      try {
        await fetchApi(`/api/devices/${ticket.device.id}/credentials`, {
          method: 'PUT',
          body: JSON.stringify({
            rdp: { username: u, password: p, domain: d, security },
          }),
        });
        setHasSavedCreds(true);
      } catch {}
    }

    setActiveCreds({ username: u, password: p, domain: d, security });
  };

  const handleClearSavedCreds = async () => {
    try {
      await fetchApi(`/api/devices/${ticket.device.id}/credentials?kind=rdp`, { method: 'DELETE' });
      setHasSavedCreds(false);
    } catch {}
  };

  const sendClipboardToRemote = () => {
    const client = clientRef.current;
    if (!client || !clipText) return;
    try {
      const stream = client.createClipboardStream('text/plain');
      const writer = new Guacamole.StringWriter(stream);
      writer.sendText(clipText);
      writer.sendEnd();
      setShowClipboard(false);
    } catch {}
  };

  const sendKeyCombo = (keysyms: number[]) => {
    const client = clientRef.current;
    if (!client) return;
    for (const ks of keysyms) client.sendKeyEvent(1, ks);
    window.setTimeout(() => {
      for (let i = keysyms.length - 1; i >= 0; i--) client.sendKeyEvent(0, keysyms[i]);
    }, 60);
  };

  const toggleFullscreen = async () => {
    if (!rootRef.current) return;
    try {
      if (!document.fullscreenElement) {
        await rootRef.current.requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
    } catch {}
  };

  const triggerManualResize = (overrideMaxH?: 0 | 720 | 1080 | 1440) => {
    if (!stageRef.current || !clientRef.current) return;
    const cap = overrideMaxH !== undefined ? overrideMaxH : maxHeightRef.current;
    const next = clampResolution(stageRef.current.clientWidth, stageRef.current.clientHeight, cap);
    try {
      clientRef.current.sendSize(next.width, next.height);
    } catch {}
  };

  const routeBadgeText =
    route === 'webrtc-direct'
      ? `WebRTC 直连${rdpStats.rttMs > 0 ? ` · ${rdpStats.rttMs}ms` : ''}`
      : route === 'wss'
      ? 'WSS 加密隧道'
      : '连接中';

  return (
    <div
      ref={rootRef}
      className="fixed inset-0 z-40 flex flex-col bg-background text-slate-100 select-none overflow-hidden"
    >
      {/* Invisible top hover zone to reveal auto-hide HUD */}
      <div
        className="fixed top-0 left-0 right-0 h-3 z-40"
        onMouseEnter={() => setHudVisible(true)}
      />

      {/* Floating Auto-Hide Top HUD */}
      <div
        onMouseLeave={() => {
          if (status === 'connected' && !showSettings && !showClipboard) {
            setHudVisible(false);
          }
        }}
        className={`fixed top-0 left-0 right-0 z-50 transition-transform duration-200 ${
          hudVisible || status !== 'connected' ? 'translate-y-0' : '-translate-y-full'
        }`}
      >
        <div className="mx-auto max-w-6xl mt-2 px-3">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-slate-700/80 bg-card/95 backdrop-blur px-3.5 py-2 shadow-2xl">
            <div className="flex items-center gap-2.5 min-w-0">
              <button
                onClick={onExit}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 transition"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                退出
              </button>
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-semibold text-white truncate">
                    {ticket.device.name}
                  </span>
                  <span className="px-1.5 py-0.5 rounded bg-secondary border border-border text-[10px] font-medium text-foreground/90">
                    网页 RDP
                  </span>
                  {remoteSize.w > 0 && (
                    <span className="text-[10px] font-mono text-slate-400 hidden sm:inline">
                      {remoteSize.w}×{remoteSize.h}
                    </span>
                  )}
                </div>
                <div className="text-[10px] text-slate-400 truncate">
                  Ctrl+Alt+H 显示/隐藏顶栏 · Ctrl+Alt+Q 脱离/恢复控制
                </div>
              </div>
            </div>

            <div className="flex items-center gap-1.5 flex-wrap">
              <button
                onClick={() => setViewOnly((v) => !v)}
                className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs transition ${
                  viewOnly
                    ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                    : 'bg-slate-800 hover:bg-slate-700 text-slate-200'
                }`}
                title="Ctrl+Alt+Q 切换只读/控制"
              >
                {viewOnly ? <Unlock className="w-3.5 h-3.5" /> : <Crosshair className="w-3.5 h-3.5" />}
                {viewOnly ? '已脱离控制' : '控制中'}
              </button>

              <button
                onClick={handleToggleAudio}
                className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs transition ${
                  enableAudio
                    ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 hover:bg-emerald-500/30'
                    : 'bg-slate-800 hover:bg-slate-700 text-slate-400'
                }`}
                title="开启/关闭 RDP 远端系统音频（切换将重新协商音频通道）"
              >
                {enableAudio ? <Volume2 className="w-3.5 h-3.5" /> : <VolumeX className="w-3.5 h-3.5" />}
                {enableAudio ? '音频开' : '音频关'}
              </button>

              <button
                onClick={() => setShowClipboard((v) => !v)}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 transition"
                title="剪贴板同步"
              >
                <Clipboard className="w-3.5 h-3.5" />
                剪贴板
              </button>

              <button
                onClick={() => sendKeyCombo([0xffe3, 0xffe9, 0xffff])}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 transition"
                title="发送 Ctrl+Alt+Del"
              >
                <KeyRound className="w-3.5 h-3.5" />
                Ctrl+Alt+Del
              </button>

              <button
                onClick={() => setShowSettings((v) => !v)}
                className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs transition ${
                  showSettings
                    ? 'bg-primary text-primary-foreground'
                    : 'bg-slate-800 hover:bg-slate-700 text-slate-200'
                }`}
              >
                <Sliders className="w-3.5 h-3.5" />
                设置
              </button>

              <button
                onClick={toggleFullscreen}
                className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 transition"
                title={isFullscreen ? '退出全屏' : '全屏'}
              >
                {isFullscreen ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Main RDP Canvas Stage */}
      <div
        ref={stageRef}
        className="flex-1 w-full h-full relative flex items-center justify-center overflow-auto bg-background"
      >
        <div ref={displayWrapRef} className="relative" />

        {/* Loading / Connecting / Error / Disconnected Overlay */}
        {(status === 'loading-creds' || status === 'connecting' || status === 'error' || status === 'disconnected') && (
          <div className="absolute inset-0 z-20 flex items-center justify-center bg-background/85 backdrop-blur-sm p-4">
            <div className="w-full max-w-md rounded-2xl border border-slate-800 bg-card p-6 text-center shadow-2xl space-y-4">
              {status === 'loading-creds' || status === 'connecting' ? (
                <>
                  <div className="w-10 h-10 rounded-full border-2 border-foreground border-t-transparent animate-spin mx-auto" />
                  <div className="text-sm font-semibold text-white">{ticket.device.name} · 网页 RDP</div>
                  <div className="text-xs text-slate-400">{statusMsg}</div>
                </>
              ) : (
                <>
                  <div className="w-11 h-11 rounded-2xl bg-rose-500/15 border border-rose-500/30 text-rose-400 flex items-center justify-center mx-auto">
                    <Monitor className="w-5 h-5" />
                  </div>
                  <div className="text-sm font-semibold text-white">
                    {status === 'error' ? '网页 RDP 连接失败' : 'RDP 会话已断开'}
                  </div>
                  <div className="text-xs text-slate-300 leading-relaxed">{statusMsg}</div>
                  <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                    <button
                      onClick={() => setReconnectSeq((n) => n + 1)}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-primary hover:bg-primary/90 text-primary-foreground text-xs font-medium transition"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      重新连接
                    </button>
                    <button
                      onClick={() => {
                        setActiveCreds(null);
                        setStatus('need-creds');
                        setStatusMsg('请修改登录凭据或安全模式后重试');
                      }}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium transition"
                    >
                      <KeyRound className="w-3.5 h-3.5" />
                      修改账号/密码
                    </button>
                    <button
                      onClick={onExit}
                      className="px-4 py-2 rounded-xl border border-slate-700 bg-slate-900 hover:bg-slate-800 text-slate-300 text-xs transition"
                    >
                      退出
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        )}

        {/* RDP Login Form Overlay */}
        {status === 'need-creds' && (
          <div className="absolute inset-0 z-30 flex items-center justify-center bg-background/90 backdrop-blur-sm p-4">
            <form
              onSubmit={handleSubmitCreds}
              className="w-full max-w-md rounded-2xl border border-slate-700/80 bg-card p-6 shadow-2xl space-y-4"
            >
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-secondary border border-border text-foreground/90 flex items-center justify-center shrink-0">
                  <Monitor className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                  <h3 className="text-base font-semibold text-white truncate">
                    登录 {ticket.device.name} (网页 RDP)
                  </h3>
                  <p className="text-xs text-slate-400 mt-0.5">
                    直连国内 ECS 23ms WebRTC UDP 通道 · 浏览器原生免插件
                  </p>
                </div>
              </div>

              <div className="space-y-3">
                <div>
                  <label className="block text-xs text-slate-300 mb-1">系统用户名</label>
                  <input
                    type="text"
                    required
                    autoFocus
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder={ticket.device.os === 'windows' ? 'Windows 用户名或微软邮箱 (如 Grey)' : 'Linux 用户名 (如 ubuntu)'}
                    className="w-full rounded-xl bg-slate-950 border border-slate-700 px-3 py-2 text-xs text-white focus:border-foreground/40 focus:outline-none"
                  />
                </div>

                <div>
                  <label className="block text-xs text-slate-300 mb-1">登录密码</label>
                  <div className="relative">
                    <input
                      type={showPassword ? 'text' : 'password'}
                      required
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="输入目标机系统密码"
                      className="w-full rounded-xl bg-slate-950 border border-slate-700 px-3 py-2 pr-9 text-xs text-white focus:border-foreground/40 focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((v) => !v)}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200"
                    >
                      {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <label className="block text-xs text-slate-400 mb-1">安全模式</label>
                    <select
                      value={security}
                      onChange={(e) => setSecurity(e.target.value as RdpSecurity)}
                      className="w-full rounded-xl bg-slate-950 border border-slate-700 px-2.5 py-2 text-xs text-slate-200 focus:border-foreground/40 focus:outline-none"
                    >
                      <option value="any">自动协商 (推荐)</option>
                      <option value="nla">Windows NLA</option>
                      <option value="tls">TLS 加密</option>
                      <option value="rdp">标准 RDP</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs text-slate-400 mb-1">域 (可选)</label>
                    <input
                      type="text"
                      value={domain}
                      onChange={(e) => setDomain(e.target.value)}
                      placeholder="通常留空"
                      className="w-full rounded-xl bg-slate-950 border border-slate-700 px-2.5 py-2 text-xs text-white focus:border-foreground/40 focus:outline-none"
                    />
                  </div>
                </div>

                <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer pt-0.5">
                  <input
                    type="checkbox"
                    checked={saveToCloud}
                    onChange={(e) => setSaveToCloud(e.target.checked)}
                    className="rounded border-slate-600 bg-slate-900 text-foreground/90"
                  />
                  <Shield className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                  <span>使用 AES-256-GCM 加密保存至我的 Cloudflare 数据库，下次免密秒连</span>
                </label>
              </div>

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={onExit}
                  className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs transition"
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="px-5 py-2 rounded-xl bg-primary hover:bg-primary/90 text-primary-foreground text-xs font-semibold transition"
                >
                  立即连接 RDP
                </button>
              </div>
            </form>
          </div>
        )}
      </div>

      {/* Always-visible compact bottom-right live telemetry pill */}
      {status === 'connected' && (
        <button
          onClick={() => setShowSettings((v) => !v)}
          className="fixed bottom-3 right-3 z-40 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border border-slate-700/80 bg-card/85 hover:bg-secondary backdrop-blur text-[11px] font-mono text-slate-200 shadow-lg transition"
          title="点击打开网页 RDP 设置面板 (Ctrl+Alt+H 呼出顶栏)"
        >
          {route === 'webrtc-direct' ? (
            <Zap className="w-3 h-3 text-emerald-400" />
          ) : (
            <Wifi className="w-3 h-3 text-foreground/90" />
          )}
          <span className={route === 'webrtc-direct' ? 'text-emerald-300' : 'text-foreground/90'}>
            {routeBadgeText}
          </span>
          <span className="text-slate-500">·</span>
          <span className="text-amber-300">{rdpStats.rxMbps.toFixed(1)}Mbps</span>
          <span className="text-slate-500">·</span>
          <span className="text-foreground/90">RDP</span>
        </button>
      )}

      {/* Clipboard Modal */}
      {showClipboard && (
        <div className="fixed top-16 right-4 z-50 w-80 rounded-2xl border border-slate-700 bg-card/95 backdrop-blur p-4 shadow-2xl space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-white">远程 RDP 剪贴板同步</span>
            <button onClick={() => setShowClipboard(false)} className="text-slate-400 hover:text-white">
              <X className="w-4 h-4" />
            </button>
          </div>
          <textarea
            rows={4}
            value={clipText}
            onChange={(e) => setClipText(e.target.value)}
            placeholder="在此粘贴文本后点击发送，即可同步到远端 Windows / Ubuntu 剪贴板"
            className="w-full rounded-xl bg-slate-950 border border-slate-700 p-2.5 text-xs text-slate-100 focus:border-foreground/40 focus:outline-none"
          />
          <div className="flex justify-end gap-2">
            <button
              onClick={async () => {
                try {
                  const t = await navigator.clipboard.readText();
                  setClipText(t);
                } catch {}
              }}
              className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-300"
            >
              读取本机
            </button>
            <button
              onClick={sendClipboardToRemote}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-primary hover:bg-primary text-xs text-primary-foreground font-medium"
            >
              <Send className="w-3 h-3" />
              发送到远端
            </button>
          </div>
        </div>
      )}

      {/* Settings Drawer */}
      {showSettings && (
        <div className="fixed top-16 right-4 z-50 w-80 max-h-[82vh] overflow-y-auto rounded-2xl border border-slate-700 bg-card/95 backdrop-blur p-4 shadow-2xl space-y-4">
          <div className="flex items-center justify-between">
            <div className="text-xs font-semibold text-white">网页 RDP 设置与诊断</div>
            <button onClick={() => setShowSettings(false)} className="text-slate-400 hover:text-white">
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* Live stats */}
          <div className="rounded-xl bg-slate-900/90 border border-slate-800 p-2.5 grid grid-cols-3 gap-2 text-center">
            <div>
              <div className="text-[10px] text-slate-500">传输路径</div>
              <div className="text-[11px] font-semibold text-emerald-300 mt-0.5">
                {route === 'webrtc-direct' ? 'WebRTC' : route === 'wss' ? 'WSS' : '...'}
              </div>
            </div>
            <div>
              <div className="text-[10px] text-slate-500">实时速率</div>
              <div className="text-[11px] font-mono text-amber-300 mt-0.5">{rdpStats.rxMbps.toFixed(1)} Mbps</div>
            </div>
            <div>
              <div className="text-[10px] text-slate-500">累计流量</div>
              <div className="text-[11px] font-mono text-foreground/90 mt-0.5">{rdpStats.totalMB.toFixed(1)} MB</div>
            </div>
          </div>

          {/* Transport mode */}
          <div className="space-y-1.5">
            <label className="text-[11px] text-slate-400">传输模式（切换将自动重连）</label>
            <div className="grid grid-cols-3 gap-1.5">
              {(
                [
                  { id: 'auto', label: '自动优先' },
                  { id: 'rtc', label: 'WebRTC' },
                  { id: 'wss', label: 'WSS 隧道' },
                ] as const
              ).map((m) => (
                <button
                  key={m.id}
                  onClick={() => setTransportMode(m.id)}
                  className={`py-1.5 rounded-lg text-[11px] font-medium transition ${
                    transportMode === m.id
                      ? 'bg-primary text-primary-foreground'
                      : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>
          </div>

          {/* Display Fit */}
          <div className="space-y-1.5">
            <label className="text-[11px] text-slate-400">画面缩放模式</label>
            <div className="grid grid-cols-3 gap-1.5">
              {(
                [
                  { id: 'fit', label: '完整适应' },
                  { id: 'actual', label: '1:1 像素' },
                  { id: 'fill', label: '铺满窗口' },
                ] as const
              ).map((m) => (
                <button
                  key={m.id}
                  onClick={() => setDisplayFit(m.id)}
                  className={`py-1.5 rounded-lg text-[11px] font-medium transition ${
                    displayFit === m.id
                      ? 'bg-primary text-primary-foreground'
                      : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>
            <div className="flex items-center justify-between pt-1">
              <label className="flex items-center gap-2 text-[11px] text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoResize}
                  onChange={(e) => setAutoResize(e.target.checked)}
                />
                <span>窗口缩放自动调整远端分辨率</span>
              </label>
              <button
                onClick={() => triggerManualResize()}
                className="px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-[10px] text-foreground/90"
              >
                立即同步
              </button>
            </div>
            <div className="pt-1.5 space-y-1">
              <div className="text-[11px] text-slate-400">远端 RDP 分辨率上限（弱网一键降级，实时生效）</div>
              <div className="grid grid-cols-4 gap-1">
                {(
                  [
                    { v: 720, label: '720p' },
                    { v: 1080, label: '1080p' },
                    { v: 1440, label: '1440p' },
                    { v: 0, label: '自动' },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.v}
                    onClick={() => {
                      setMaxHeight(item.v);
                      maxHeightRef.current = item.v;
                      triggerManualResize(item.v);
                    }}
                    className={`py-1 rounded-lg text-[11px] font-mono transition ${
                      maxHeight === item.v
                        ? 'bg-emerald-600 text-white'
                        : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Audio Toggle */}
          <div className="flex items-center justify-between rounded-xl bg-slate-900/90 border border-slate-800 px-3 py-2">
            <div className="flex items-center gap-2 text-xs text-slate-200">
              {enableAudio ? (
                <Volume2 className="w-3.5 h-3.5 text-emerald-400" />
              ) : (
                <VolumeX className="w-3.5 h-3.5 text-slate-500" />
              )}
              <div>
                <div className="font-medium">RDP 远端音频播放</div>
                <div className="text-[10px] text-slate-500">切换将自动重连并生效</div>
              </div>
            </div>
            <button
              onClick={handleToggleAudio}
              className={`px-2.5 py-1 rounded-lg text-[11px] font-medium transition ${
                enableAudio
                  ? 'bg-emerald-600 hover:bg-emerald-500 text-white'
                  : 'bg-slate-800 hover:bg-slate-700 text-slate-300'
              }`}
            >
              {enableAudio ? '已开启' : '已关闭'}
            </button>
          </div>

          {/* Color depth & security */}
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="block text-[11px] text-slate-400 mb-1">色深画质</label>
              <select
                value={colorDepth}
                onChange={(e) => setColorDepth(Number(e.target.value) === 16 ? 16 : 24)}
                className="w-full rounded-lg bg-slate-950 border border-slate-700 px-2 py-1.5 text-xs text-slate-200"
              >
                <option value={24}>24-bit 真彩</option>
                <option value={16}>16-bit 省流</option>
              </select>
            </div>
            <div>
              <label className="block text-[11px] text-slate-400 mb-1">安全协议</label>
              <select
                value={security}
                onChange={(e) => {
                  const next = e.target.value as RdpSecurity;
                  setSecurity(next);
                  if (activeCreds) {
                    setActiveCreds({ ...activeCreds, security: next });
                  }
                }}
                className="w-full rounded-lg bg-slate-950 border border-slate-700 px-2 py-1.5 text-xs text-slate-200"
              >
                <option value="any">自动 (Any)</option>
                <option value="nla">Windows NLA</option>
                <option value="tls">TLS</option>
                <option value="rdp">标准 RDP</option>
              </select>
            </div>
          </div>

          {/* Quick shortcuts */}
          <div className="space-y-1.5">
            <label className="text-[11px] text-slate-400">快捷组合键</label>
            <div className="grid grid-cols-2 gap-1.5">
              <button
                onClick={() => sendKeyCombo([0xffe3, 0xffe9, 0xffff])}
                className="py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-200"
              >
                Ctrl + Alt + Del
              </button>
              <button
                onClick={() => sendKeyCombo([0xffeb])}
                className="py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-200"
              >
                Win 开始键
              </button>
              <button
                onClick={() => sendKeyCombo([0xffe9, 0xff09])}
                className="py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-200"
              >
                Alt + Tab
              </button>
              <button
                onClick={() => sendKeyCombo([0xff1b])}
                className="py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-200"
              >
                Esc
              </button>
            </div>
          </div>

          {/* Port & Reconnect */}
          <div className="flex items-center gap-2">
            <input
              type="number"
              value={portInput}
              onChange={(e) => setPortInput(parseInt(e.target.value, 10) || 3389)}
              className="w-24 rounded-lg bg-slate-950 border border-slate-700 px-2.5 py-1.5 text-xs font-mono text-white"
            />
            <button
              onClick={() => {
                if (portInput !== ticket.port) onChangePort(portInput);
                else setReconnectSeq((n) => n + 1);
              }}
              className="flex-1 inline-flex items-center justify-center gap-1 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              重连 RDP
            </button>
          </div>

          {/* Credentials actions */}
          <div className="pt-2 border-t border-slate-800 flex items-center justify-between gap-2">
            <button
              onClick={() => {
                setShowSettings(false);
                setActiveCreds(null);
                setStatus('need-creds');
              }}
              className="text-[11px] text-foreground/90 hover:underline"
            >
              切换账号 / 密码
            </button>
            {hasSavedCreds && (
              <button
                onClick={handleClearSavedCreds}
                className="inline-flex items-center gap-1 text-[11px] text-rose-400 hover:underline"
              >
                <Trash2 className="w-3 h-3" />
                清除云端密码
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
