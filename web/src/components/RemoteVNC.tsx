import React, { useEffect, useRef, useState } from 'react';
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
} from 'lucide-react';
// @ts-ignore - @novnc/novnc v1.7+ exports ./core/rfb.js as default root entry
import RFB from '@novnc/novnc';
import { VNCTicketResponse } from '../types';
import { fetchApi } from '../api';
import { connectVNCOverRTC, VNCRtcChannelAdapter, VNCRtcRoute } from '../lib/vncRtcAdapter';
import { loadReleaseHotkey, matchesReleaseHotkey, lockBrowserKeyboard, unlockBrowserKeyboard } from '../lib/hotkeys';

interface Props {
  ticket: VNCTicketResponse;
  onChangePort: (port: number) => void;
  onExit: () => void;
}

interface VNCPrefs {
  qualityLevel: number;
  compressionLevel: number;
  displayFit: 'fit' | 'fill' | 'actual';
  transportMode: 'auto' | 'rtc' | 'wss';
  resizeSession: boolean;
  showDotCursor: boolean;
}

const VNC_PREFS_KEY = 'cf_remote_vnc_prefs_v1';

function loadVNCPrefs(): VNCPrefs {
  try {
    const raw = localStorage.getItem(VNC_PREFS_KEY);
    if (raw) {
      const p = JSON.parse(raw);
      return {
        qualityLevel: typeof p.qualityLevel === 'number' ? p.qualityLevel : 6,
        compressionLevel: typeof p.compressionLevel === 'number' ? p.compressionLevel : 0,
        displayFit: p.displayFit === 'fill' || p.displayFit === 'actual' ? p.displayFit : 'fit',
        transportMode: p.transportMode === 'rtc' || p.transportMode === 'wss' ? p.transportMode : 'auto',
        resizeSession: Boolean(p.resizeSession),
        showDotCursor: Boolean(p.showDotCursor),
      };
    }
  } catch {}
  return {
    qualityLevel: 6,
    compressionLevel: 0,
    displayFit: 'fit',
    transportMode: 'auto',
    resizeSession: false,
    showDotCursor: false,
  };
}

export const RemoteVNC: React.FC<Props> = ({ ticket, onChangePort, onExit }) => {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const screenRef = useRef<HTMLDivElement | null>(null);
  const rfbRef = useRef<any>(null);
  const rtcAdapterRef = useRef<VNCRtcChannelAdapter | null>(null);

  const initialPrefs = useRef<VNCPrefs>(loadVNCPrefs()).current;

  const [status, setStatus] = useState<'connecting' | 'connected' | 'disconnected' | 'error'>('connecting');
  const [statusMsg, setStatusMsg] = useState('正在建立系统原生 VNC 通道...');
  const [route, setRoute] = useState<'connecting' | VNCRtcRoute | 'wss'>('connecting');
  const [desktopName, setDesktopName] = useState(ticket.device.name);
  const [vncStats, setVncStats] = useState<{ rttMs: number; rxMbps: number; totalMB: number; fps: number }>({
    rttMs: 0,
    rxMbps: 0,
    totalMB: 0,
    fps: 0,
  });

  // Cloud D1 encrypted credentials (AES-256-GCM synced across all user devices)
  const [needCreds, setNeedCreds] = useState(false);
  const [needUsername, setNeedUsername] = useState(ticket.device.os === 'darwin');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [saveToCloud, setSaveToCloud] = useState(true);
  const autoCredsTriedRef = useRef(false);

  // Controls
  const [viewOnly, setViewOnly] = useState(false);
  const viewOnlyRef = useRef(false);
  viewOnlyRef.current = viewOnly;

  const [displayFit, setDisplayFit] = useState<'fit' | 'fill' | 'actual'>(initialPrefs.displayFit);
  const [hudVisible, setHudVisible] = useState(false);
  const [qualityLevel, setQualityLevel] = useState(initialPrefs.qualityLevel);
  const [compressionLevel, setCompressionLevel] = useState(initialPrefs.compressionLevel);
  const [transportMode, setTransportMode] = useState<'auto' | 'rtc' | 'wss'>(initialPrefs.transportMode);
  const [resizeSession, setResizeSession] = useState(initialPrefs.resizeSession);
  const [showDotCursor, setShowDotCursor] = useState(initialPrefs.showDotCursor);
  const [reconnectSeq, setReconnectSeq] = useState(0);
  const [portInput, setPortInput] = useState(ticket.port || 5900);
  const [showSettings, setShowSettings] = useState(false);
  const [showClipboard, setShowClipboard] = useState(false);
  const [clipText, setClipText] = useState('');
  const [isFullscreen, setIsFullscreen] = useState(false);

  useEffect(() => {
    try {
      localStorage.setItem(
        VNC_PREFS_KEY,
        JSON.stringify({
          qualityLevel,
          compressionLevel,
          displayFit,
          transportMode,
          resizeSession,
          showDotCursor,
        })
      );
    } catch {}
  }, [qualityLevel, compressionLevel, displayFit, transportMode, resizeSession, showDotCursor]);

  const toggleViewOnly = (force?: boolean) => {
    const next = force !== undefined ? force : !viewOnlyRef.current;
    setViewOnly(next);
    if (rfbRef.current) {
      rfbRef.current.viewOnly = next;
      if (next) {
        rfbRef.current.blur();
        if (document.fullscreenElement) {
          document.exitFullscreen().catch(() => {});
          setIsFullscreen(false);
        }
      } else {
        rfbRef.current.focus();
      }
    }
  };

  // Global hotkeys: custom release hotkey (default Ctrl+Alt+Q) & Ctrl+Alt+H (toggle floating top HUD)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const hk = loadReleaseHotkey();
      if (matchesReleaseHotkey(e, hk)) {
        e.preventDefault();
        e.stopPropagation();
        toggleViewOnly();
      } else if (e.ctrlKey && e.altKey && (e.code === 'KeyH' || e.key.toLowerCase() === 'h')) {
        e.preventDefault();
        e.stopPropagation();
        setHudVisible((v) => !v);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, []);

  // Keep fullscreen + Keyboard Lock synced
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

  useEffect(() => {
    if (!screenRef.current) return;
    let cancelled = false;
    const abortCtrl = new AbortController();

    setStatus('connecting');
    setRoute('connecting');
    setStatusMsg(`正在连接 ${ticket.device.name} 系统原生 VNC (:${ticket.port})...`);
    setNeedCreds(false);
    autoCredsTriedRef.current = false;

    const cloudCredsPromise = fetchApi<{ vnc?: { username?: string; password?: string } | null }>(
      `/api/devices/${ticket.device.id}/credentials`
    )
      .then((res) => {
        if (cancelled) return null;
        if (res?.vnc?.username) setUsername(res.vnc.username);
        if (res?.vnc?.password) setPassword(res.vnc.password);
        return res?.vnc || null;
      })
      .catch(() => null);

    let rfb: any = null;
    let rtcAdapter: VNCRtcChannelAdapter | null = null;
    let statsTimer: number | null = null;

    const startConnection = async () => {
      if (ticket.rtc && transportMode !== 'wss') {
        setStatusMsg(`正在尝试 WebRTC 直连 ${ticket.device.name} 原生 VNC (:${ticket.port})...`);
        try {
          const res = await connectVNCOverRTC({
            rtc: ticket.rtc,
            deviceId: ticket.device.id,
            port: ticket.port,
            timeoutMs: 4000,
            signal: abortCtrl.signal,
            onRouteUpdate: (nextRoute) => {
              if (!cancelled) setRoute(nextRoute);
            },
          });
          if (cancelled) {
            res.adapter.close();
            return;
          }
          rtcAdapter = res.adapter;
          rtcAdapterRef.current = res.adapter;
          setRoute(res.route);
        } catch (err: any) {
          if (cancelled) return;
          if (transportMode === 'rtc') {
            setStatus('error');
            setStatusMsg(`强制 WebRTC 直连失败：${err?.message || '连接超时'}，请切换为「自动」或「WSS」`);
            return;
          }
          setRoute('wss');
          setStatusMsg(`WebRTC 未连通，已自动切换至云端 WSS 隧道连接 (:${ticket.port})...`);
        }
      } else {
        setRoute('wss');
      }

      if (cancelled || !screenRef.current) {
        rtcAdapter?.close();
        return;
      }

      try {
        rfb = rtcAdapter
          ? new RFB(screenRef.current, rtcAdapter)
          : new RFB(screenRef.current, ticket.ws_url, {
              wsProtocols: [],
            });
        rfb.scaleViewport = displayFit !== 'actual';
        rfb.clipViewport = false;
        rfb.resizeSession = resizeSession;
        rfb.viewOnly = false;
        rfb.qualityLevel = qualityLevel;
        rfb.compressionLevel = compressionLevel;
        rfb.showDotCursor = showDotCursor;
        rfbRef.current = rfb;

        // Live 1s telemetry collector (RTT, RX Mbps, Total MB, and estimated RFB update FPS)
        let prevRx = 0;
        let prevFlushes = 0;
        let prevTs = performance.now();
        let fbuCount = 0;
        const origFlip = rfb?._display?.flip?.bind(rfb._display);
        if (rfb?._display && typeof origFlip === 'function') {
          rfb._display.flip = (...args: any[]) => {
            fbuCount += 1;
            return origFlip(...args);
          };
        }
        statsTimer = window.setInterval(async () => {
          if (cancelled) return;
          const now = performance.now();
          const dt = Math.max(0.2, (now - prevTs) / 1000);
          prevTs = now;
          const fps = Math.round((fbuCount - prevFlushes) / dt);
          prevFlushes = fbuCount;

          if (rtcAdapter) {
            const st = await rtcAdapter.getLiveStats();
            const rxDelta = Math.max(0, st.rxBytes - prevRx);
            prevRx = st.rxBytes;
            setRoute(st.route);
            setVncStats({
              rttMs: st.rttMs,
              rxMbps: Number(((rxDelta * 8) / dt / 1e6).toFixed(2)),
              totalMB: Number((st.rxBytes / (1024 * 1024)).toFixed(1)),
              fps,
            });
          } else {
            setVncStats((prev) => ({ ...prev, fps }));
          }
        }, 1000);

        rfb.addEventListener('connect', () => {
          if (cancelled) return;
          setStatus('connected');
          setStatusMsg('已连接系统原生 VNC');
          setNeedCreds(false);
          rfb.focus();
        });

        rfb.addEventListener('disconnect', (e: any) => {
          if (cancelled) return;
          setStatus('disconnected');
          if (e?.detail?.clean) {
            setStatusMsg('原生 VNC 会话已断开');
          } else {
            setStatusMsg(
              `连接中断（请确认目标设备 ${ticket.port} 端口 VNC/屏幕共享已开启，或用户名密码正确）`
            );
          }
        });

        rfb.addEventListener('credentialsrequired', async (e: any) => {
          if (cancelled) return;
          const types: string[] = e?.detail?.types || [];
          const asksUser = types.includes('username');
          setNeedUsername(asksUser);

          // Auto-submit encrypted credentials saved in user's Cloudflare D1 database
          const saved = await cloudCredsPromise;
          if (cancelled || rfbRef.current !== rfb) return;
          if (!autoCredsTriedRef.current && saved?.password && (!asksUser || saved?.username)) {
            autoCredsTriedRef.current = true;
            setStatusMsg('正在使用云端保存的 VNC 凭据自动登录...');
            const creds: Record<string, string> = { password: saved.password };
            if (asksUser && saved.username) creds.username = saved.username;
            rfb.sendCredentials(creds);
            return;
          }

          setNeedCreds(true);
          setStatusMsg('系统原生 VNC 需要认证凭据');
        });

        rfb.addEventListener('securityfailure', (e: any) => {
          if (cancelled) return;
          setStatus('error');
          setNeedCreds(true);
          setStatusMsg(`认证失败：${e?.detail?.reason || '用户名或密码错误'}`);
        });

        rfb.addEventListener('desktopname', (e: any) => {
          if (cancelled) return;
          if (e?.detail?.name) setDesktopName(e.detail.name);
        });
      } catch (err: any) {
        if (cancelled) return;
        setStatus('error');
        setStatusMsg(err?.message || '初始化 noVNC 失败');
      }
    };

    startConnection();

    return () => {
      cancelled = true;
      abortCtrl.abort();
      if (statsTimer !== null) window.clearInterval(statsTimer);
      try {
        rfb?.disconnect();
      } catch {}
      try {
        rtcAdapter?.close();
      } catch {}
      rfbRef.current = null;
      rtcAdapterRef.current = null;
    };
  }, [ticket, transportMode, reconnectSeq]);

  const submitCredentials = (e: React.FormEvent) => {
    e.preventDefault();
    if (!rfbRef.current) return;
    const creds: Record<string, string> = { password };
    if (needUsername) creds.username = username.trim();
    if (saveToCloud) {
      fetchApi(`/api/devices/${ticket.device.id}/credentials`, {
        method: 'PUT',
        body: JSON.stringify({ vnc: creds }),
      }).catch(() => {});
    }
    rfbRef.current.sendCredentials(creds);
    setNeedCreds(false);
    setStatusMsg('正在校验凭据...');
  };

  const applyQuality = (q: number, c: number) => {
    setQualityLevel(q);
    setCompressionLevel(c);
    if (rfbRef.current) {
      rfbRef.current.qualityLevel = q;
      rfbRef.current.compressionLevel = c;
    }
  };

  const applyDisplayFit = (mode: 'fit' | 'fill' | 'actual') => {
    setDisplayFit(mode);
    if (rfbRef.current) {
      rfbRef.current.scaleViewport = mode !== 'actual';
      rfbRef.current.clipViewport = false;
    }
  };

  const toggleFullscreen = async () => {
    if (!document.fullscreenElement && rootRef.current) {
      await rootRef.current.requestFullscreen().catch(() => {});
      setIsFullscreen(true);
    } else if (document.fullscreenElement) {
      await document.exitFullscreen().catch(() => {});
      setIsFullscreen(false);
    }
  };

  const routeBadge = (() => {
    switch (route) {
      case 'lan':
        return { text: '局域网直连', icon: Zap, cls: 'border-emerald-400/50 bg-emerald-500/20 text-emerald-300' };
      case 'p2p':
        return { text: 'P2P 直连', icon: Wifi, cls: 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300' };
      case 'turn':
        return { text: '国内 TURN', icon: Wifi, cls: 'border-border bg-secondary text-foreground/90' };
      case 'wss':
        return { text: '云端 WSS', icon: Wifi, cls: 'border-border bg-secondary text-foreground/90' };
      default:
        return { text: '探测通道...', icon: Wifi, cls: 'border-amber-500/35 bg-amber-500/15 text-amber-300' };
    }
  })();
  const RouteIcon = routeBadge.icon;

  const effectiveHudShown = hudVisible || showSettings || showClipboard || status !== 'connected';

  return (
    <div ref={rootRef} className="fixed inset-0 z-40 flex flex-col bg-background select-none overflow-hidden">
      {!effectiveHudShown && (
        <button
          onClick={() => setHudVisible(true)}
          title="点击或按 Ctrl + Alt + H 唤出顶部控制栏"
          className="fixed top-0 left-1/2 -translate-x-1/2 z-40 group px-4 py-1 rounded-b-xl bg-slate-900/55 hover:bg-slate-900/95 border-x border-b border-slate-700/50 text-[10px] text-slate-300/75 hover:text-white backdrop-blur transition-all flex items-center gap-1.5"
        >
          <span className="w-6 h-1 rounded-full bg-slate-400/70 group-hover:bg-primary/90 transition" />
          <span className="hidden group-hover:inline">Ctrl+Alt+H 呼出控制栏</span>
        </button>
      )}

      {/* Floating Top HUD */}
      {effectiveHudShown && (
        <div className="absolute top-0 inset-x-0 z-40 flex items-center justify-between gap-2 px-3 py-2 border-b border-slate-800 bg-card/92 backdrop-blur-md shadow-2xl text-xs overflow-x-auto">
        <div className="flex items-center gap-2 shrink-0">
          <button
            onClick={onExit}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 transition"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            返回
          </button>

          <div className="inline-flex items-center gap-1.5 font-semibold text-white">
            <Monitor className="w-3.5 h-3.5 text-foreground/90" />
            <span className="max-w-[160px] truncate">{desktopName}</span>
          </div>

          <span
            className={`px-2 py-0.5 rounded-full border text-[11px] ${
              status === 'connected'
                ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                : status === 'connecting'
                ? 'border-amber-500/40 bg-amber-500/15 text-amber-300'
                : 'border-rose-500/40 bg-rose-500/15 text-rose-300'
            }`}
          >
            原生 VNC :{ticket.port} ·{' '}
            {status === 'connected' ? '已连接' : status === 'connecting' ? '连接中' : '未连接'}
          </span>

          <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[11px] ${routeBadge.cls}`}>
            <RouteIcon className="w-3 h-3" />
            {routeBadge.text}
          </span>

          {status === 'connected' && (
            <span className="hidden sm:inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-lg border border-slate-700/80 bg-slate-900/90 text-[11px] font-mono text-slate-300">
              {vncStats.rttMs > 0 && <span className="text-emerald-300">{vncStats.rttMs}ms</span>}
              <span>{vncStats.fps}fps</span>
              {vncStats.rxMbps > 0 && <span className="text-amber-300">{vncStats.rxMbps.toFixed(1)}Mbps</span>}
              <span className="text-slate-500">VNC·Q{qualityLevel}/C{compressionLevel}</span>
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            onClick={() => toggleViewOnly()}
            className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border text-[11px] font-medium transition ${
              !viewOnly
                ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                : 'border-amber-500/40 bg-amber-500/15 text-amber-300'
            }`}
            title="快捷键 Ctrl + Alt + Q 随时脱离或恢复控制"
          >
            {!viewOnly ? (
              <>
                <Crosshair className="w-3.5 h-3.5" />
                <span className="hidden lg:inline">控制中 (Ctrl+Alt+Q 脱离)</span>
                <span className="lg:hidden">控制中</span>
              </>
            ) : (
              <>
                <Unlock className="w-3.5 h-3.5" />
                <span>已脱离</span>
              </>
            )}
          </button>

          <div className="inline-flex rounded-lg bg-slate-900 p-0.5 border border-slate-800 text-[11px]">
            {(
              [
                { id: 'fit', label: '完整' },
                { id: 'fill', label: '铺满' },
                { id: 'actual', label: '1:1' },
              ] as const
            ).map((m) => (
              <button
                key={m.id}
                onClick={() => applyDisplayFit(m.id)}
                className={`px-2 py-1 rounded-md transition ${
                  displayFit === m.id ? 'bg-primary text-primary-foreground' : 'text-slate-400 hover:text-primary-foreground'
                }`}
              >
                {m.label}
              </button>
            ))}
          </div>

          <button
            onClick={() => {
              setShowSettings((v) => !v);
              setShowClipboard(false);
            }}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700/80 transition"
          >
            <Sliders className="w-3.5 h-3.5 text-foreground/90" />
            <span>画质/端口</span>
          </button>

          <button
            onClick={() => {
              setShowClipboard((v) => !v);
              setShowSettings(false);
            }}
            className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 transition"
            title="同步剪贴板"
          >
            <Clipboard className="w-4 h-4" />
          </button>

          <button
            onClick={() => onChangePort(ticket.port)}
            className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 transition"
            title="重新连接"
          >
            <RefreshCw className="w-4 h-4" />
          </button>

          <button
            onClick={toggleFullscreen}
            className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 transition"
            title="全屏"
          >
            {isFullscreen ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
          </button>

          <button
            onClick={() => {
              setHudVisible(false);
              setShowSettings(false);
              setShowClipboard(false);
            }}
            className="px-2 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-[11px] transition"
            title="隐藏顶栏（按 Ctrl + Alt + H 随时唤出）"
          >
            隐藏
          </button>
        </div>
      </div>
      )}

      {/* Quality, Transport & Port Popover */}
      {showSettings && (
        <div className="absolute right-3 top-12 z-50 w-80 rounded-xl border border-slate-700 bg-secondary p-4 shadow-2xl space-y-3.5 text-xs max-h-[82vh] overflow-y-auto">
          <div className="flex items-center justify-between font-medium text-white">
            <span>原生 VNC 传输、画质与操控</span>
            <button onClick={() => setShowSettings(false)}>
              <X className="w-3.5 h-3.5 text-slate-400" />
            </button>
          </div>

          <div>
            <label className="block text-slate-400 mb-1">传输通道模式（更改后立即重连）</label>
            <div className="grid grid-cols-3 gap-1.5">
              {(
                [
                  { id: 'auto', label: '自动(P2P优先)' },
                  { id: 'rtc', label: '仅 WebRTC' },
                  { id: 'wss', label: '仅 WSS' },
                ] as const
              ).map((m) => (
                <button
                  key={m.id}
                  onClick={() => setTransportMode(m.id)}
                  className={`py-1.5 rounded-lg border text-[11px] ${
                    transportMode === m.id
                      ? 'bg-primary border-foreground/50 text-primary-foreground'
                      : 'bg-slate-800 border-slate-700 text-slate-300'
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="block text-slate-400 mb-1">画质与流畅度预设（局域网/P2P 建议压缩 0）</label>
            <div className="grid grid-cols-4 gap-1.5">
              {[
                { label: '极速', q: 2, c: 0 },
                { label: '均衡', q: 6, c: 0 },
                { label: '高清', q: 8, c: 0 },
                { label: '原画', q: 9, c: 0 },
              ].map((p) => (
                <button
                  key={p.label}
                  onClick={() => applyQuality(p.q, p.c)}
                  className={`py-1.5 rounded-lg border ${
                    qualityLevel === p.q && compressionLevel === p.c
                      ? 'bg-primary border-foreground/50 text-primary-foreground'
                      : 'bg-slate-800 border-slate-700 text-slate-300'
                  }`}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-2">
            <div>
              <div className="flex justify-between text-[11px] text-slate-400 mb-0.5">
                <span>JPEG 画质等级</span>
                <span className="font-mono text-foreground/90">{qualityLevel} / 9</span>
              </div>
              <input
                type="range"
                min={0}
                max={9}
                value={qualityLevel}
                onChange={(e) => applyQuality(Number(e.target.value), compressionLevel)}
                className="w-full accent-sky-500"
              />
            </div>
            <div>
              <div className="flex justify-between text-[11px] text-slate-400 mb-0.5">
                <span>Zlib 压缩等级（0 = 最低延迟）</span>
                <span className="font-mono text-amber-300">{compressionLevel} / 9</span>
              </div>
              <input
                type="range"
                min={0}
                max={9}
                value={compressionLevel}
                onChange={(e) => applyQuality(qualityLevel, Number(e.target.value))}
                className="w-full accent-amber-500"
              />
            </div>
          </div>

          <div className="space-y-1.5 pt-1 border-t border-slate-800">
            <label className="flex items-center justify-between text-[11px] text-slate-300 cursor-pointer">
              <span>自适应远端分辨率 (resizeSession)</span>
              <input
                type="checkbox"
                checked={resizeSession}
                onChange={(e) => {
                  const v = e.target.checked;
                  setResizeSession(v);
                  if (rfbRef.current) rfbRef.current.resizeSession = v;
                }}
              />
            </label>
            <label className="flex items-center justify-between text-[11px] text-slate-300 cursor-pointer">
              <span>显示圆点辅助光标 (showDotCursor)</span>
              <input
                type="checkbox"
                checked={showDotCursor}
                onChange={(e) => {
                  const v = e.target.checked;
                  setShowDotCursor(v);
                  if (rfbRef.current) rfbRef.current.showDotCursor = v;
                }}
              />
            </label>
          </div>

          <div className="space-y-1.5 pt-1 border-t border-slate-800">
            <label className="block text-[11px] text-slate-400">发送快捷组合键</label>
            <div className="grid grid-cols-2 gap-1.5">
              <button
                onClick={() => {
                  if (!rfbRef.current) return;
                  rfbRef.current.sendKey(0xffe7, 'MetaLeft', true);
                  rfbRef.current.sendKey(0x0020, 'Space', true);
                  rfbRef.current.sendKey(0x0020, 'Space', false);
                  rfbRef.current.sendKey(0xffe7, 'MetaLeft', false);
                }}
                className="py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700"
              >
                ⌘ + Space
              </button>
              <button
                onClick={() => {
                  if (!rfbRef.current) return;
                  rfbRef.current.sendKey(0xffe7, 'MetaLeft', true);
                  rfbRef.current.sendKey(0xff09, 'Tab', true);
                  rfbRef.current.sendKey(0xff09, 'Tab', false);
                  rfbRef.current.sendKey(0xffe7, 'MetaLeft', false);
                }}
                className="py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700"
              >
                ⌘ + Tab
              </button>
              <button
                onClick={() => rfbRef.current?.sendCtrlAltDel?.()}
                className="py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700"
              >
                Ctrl + Alt + Del
              </button>
              <button
                onClick={() => {
                  if (!rfbRef.current) return;
                  rfbRef.current.sendKey(0xff1b, 'Escape', true);
                  rfbRef.current.sendKey(0xff1b, 'Escape', false);
                }}
                className="py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700"
              >
                Esc
              </button>
            </div>
          </div>

          <div className="pt-1 border-t border-slate-800">
            <label className="block text-slate-400 mb-1">目标机 VNC 端口（默认 5900）</label>
            <div className="flex gap-2">
              <input
                type="number"
                value={portInput}
                onChange={(e) => setPortInput(Number(e.target.value) || 5900)}
                className="flex-1 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white"
              />
              <button
                onClick={() => {
                  setShowSettings(false);
                  if (portInput !== ticket.port) onChangePort(portInput);
                  else setReconnectSeq((n) => n + 1);
                }}
                className="px-3 py-1.5 rounded-lg bg-primary hover:bg-primary/90 text-primary-foreground font-medium"
              >
                重连
              </button>
            </div>
          </div>

          <div className="rounded-lg bg-slate-900/80 border border-slate-800 p-2 text-[10px] text-slate-400 leading-relaxed">
            提示：苹果自带屏幕共享（VNC/RFB）本质是分块位图传输（非 H.264 视频），帧率通常在 15–30fps；如需 60fps+ 丝滑画面，请使用「网页桌面 (H.264)」。
          </div>

          <button
            onClick={() => {
              fetchApi(`/api/devices/${ticket.device.id}/credentials?kind=vnc`, { method: 'DELETE' }).catch(() => {});
              setPassword('');
              setShowSettings(false);
            }}
            className="w-full py-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 hover:bg-rose-500/20 text-rose-300 text-[11px] transition"
          >
            清除云端保存的 VNC 密码
          </button>
        </div>
      )}

      {/* Clipboard Popover */}
      {showClipboard && (
        <div className="absolute right-3 top-12 z-50 w-72 rounded-xl border border-slate-700 bg-secondary p-3 shadow-2xl space-y-2 text-xs">
          <div className="flex items-center justify-between font-medium text-slate-200">
            <span>发送文本到远端剪贴板</span>
            <button onClick={() => setShowClipboard(false)}>
              <X className="w-3.5 h-3.5 text-slate-400" />
            </button>
          </div>
          <textarea
            rows={3}
            value={clipText}
            onChange={(e) => setClipText(e.target.value)}
            placeholder="输入要写入远端的文本..."
            className="w-full rounded-lg border border-slate-700 bg-slate-950 p-2 text-xs text-white"
          />
          <button
            onClick={() => {
              if (clipText && rfbRef.current) {
                rfbRef.current.clipboardPasteFrom(clipText);
                setShowClipboard(false);
              }
            }}
            className="w-full inline-flex items-center justify-center gap-1 py-1.5 rounded-lg bg-primary hover:bg-primary/90 text-primary-foreground font-medium"
          >
            <Send className="w-3.5 h-3.5" />
            发送
          </button>
        </div>
      )}

      {/* Main VNC Canvas Container */}
      <div className="flex-1 min-h-0 min-w-0 relative bg-black overflow-hidden">
        {viewOnly && status === 'connected' && (
          <div
            onClick={() => toggleViewOnly(false)}
            className="absolute top-3 left-1/2 -translate-x-1/2 z-30 cursor-pointer inline-flex items-center gap-2 rounded-full border border-amber-400/50 bg-amber-950/90 px-4 py-1.5 text-xs text-amber-200 shadow-xl"
          >
            <Unlock className="w-3.5 h-3.5" />
            <span>已脱离键鼠控制（仅观看）— 点击此处或按 Ctrl+Alt+Q 恢复控制</span>
          </div>
        )}

        {status !== 'connected' && !needCreds && (
          <div className="absolute inset-0 z-20 flex flex-col items-center justify-center bg-black/80 gap-3 p-4 text-center">
            {status === 'connecting' && (
              <div className="w-8 h-8 rounded-full border-2 border-foreground/50 border-t-transparent animate-spin" />
            )}
            <div className="text-sm text-slate-200 max-w-md">{statusMsg}</div>
            {status !== 'connecting' && (
              <button
                onClick={() => onChangePort(ticket.port)}
                className="px-4 py-1.5 rounded-lg bg-primary hover:bg-primary/90 text-primary-foreground text-xs font-medium"
              >
                重新连接
              </button>
            )}
          </div>
        )}

        {needCreds && (
          <div className="absolute inset-0 z-30 flex items-center justify-center bg-black/85 backdrop-blur-sm p-4">
            <form
              onSubmit={submitCredentials}
              className="w-full max-w-sm rounded-2xl border border-slate-700 bg-card p-5 shadow-2xl space-y-3.5"
            >
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-secondary border border-border text-foreground/90 flex items-center justify-center">
                  <KeyRound className="w-4 h-4" />
                </div>
                <div>
                  <div className="text-sm font-semibold text-white">系统原生 VNC 登录</div>
                  <div className="text-[11px] text-slate-400">
                    {needUsername
                      ? 'Apple 屏幕共享认证：请输入 Mac 系统用户名与开机密码'
                      : '请输入目标设备 VNC 访问密码'}
                  </div>
                </div>
              </div>

              {status === 'error' && (
                <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                  {statusMsg}
                </div>
              )}

              {needUsername && (
                <div>
                  <label className="block text-[11px] text-slate-400 mb-1">系统用户名</label>
                  <input
                    required
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder="如 macOS 用户名"
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white focus:border-foreground/40 focus:outline-none"
                  />
                </div>
              )}

              <div>
                <label className="block text-[11px] text-slate-400 mb-1">登录密码</label>
                <input
                  type="password"
                  required
                  autoFocus
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="输入系统/VNC 密码"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white focus:border-foreground/40 focus:outline-none"
                />
              </div>

              <label className="flex items-center gap-2 text-[11px] text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={saveToCloud}
                  onChange={(e) => setSaveToCloud(e.target.checked)}
                />
                <span>AES-256 加密保存到我的 Cloudflare 数据库（所有端自动免密登录）</span>
              </label>

              <button
                type="submit"
                className="w-full py-2.5 rounded-xl bg-primary hover:bg-primary/90 text-primary-foreground text-xs font-medium transition"
              >
                连接系统原生桌面
              </button>
            </form>
          </div>
        )}

        <div
          ref={screenRef}
          className={`w-full h-full touch-none [&_canvas]:!cursor-default ${
            displayFit === 'actual' ? 'overflow-auto' : ''
          }`}
        />

        {/* Always-visible compact bottom-right live telemetry pill (click to open HUD) */}
        {status === 'connected' && !effectiveHudShown && (
          <button
            onClick={() => setHudVisible(true)}
            title="点击展开控制栏（或按 Ctrl+Alt+H）"
            className="fixed bottom-2.5 right-3 z-30 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-950/75 hover:bg-slate-900/95 border border-slate-700/60 text-[10px] font-mono text-slate-300 backdrop-blur transition shadow-lg"
          >
            <RouteIcon className="w-3 h-3 text-emerald-400" />
            <span className="text-emerald-300">{routeBadge.text}</span>
            {vncStats.rttMs > 0 && <span>· {vncStats.rttMs}ms</span>}
            <span className="text-foreground/90">· {vncStats.fps}fps</span>
            {vncStats.rxMbps > 0 && <span className="text-amber-300">· {vncStats.rxMbps.toFixed(1)}Mbps</span>}
            <span className="text-slate-500">(VNC)</span>
          </button>
        )}
      </div>
    </div>
  );
};
