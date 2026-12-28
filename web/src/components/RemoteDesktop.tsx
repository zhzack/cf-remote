import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  Maximize2,
  Minimize2,
  Terminal,
  Monitor,
  Clipboard,
  Keyboard,
  Sliders,
  Wifi,
  Zap,
  Send,
  X,
} from 'lucide-react';
import { ConnectTicketResponse, ScreenDesc } from '../types';
import { ConnectionRoute, RemoteRTCClient, VideoQualityPreset, VideoStats } from '../lib/rtcClient';
import { RemoteTerminal } from './RemoteTerminal';

interface Props {
  ticket: ConnectTicketResponse;
  onExit: () => void;
}

export const RemoteDesktop: React.FC<Props> = ({ ticket, onExit }) => {
  const [route, setRoute] = useState<ConnectionRoute>('connecting');
  const [statusText, setStatusText] = useState('正在初始化连接...');
  const [errorMsg, setErrorMsg] = useState('');
  const [stats, setStats] = useState<VideoStats>({
    engine: 'none',
    width: 0,
    height: 0,
    fps: 0,
    rttMs: 0,
    route: 'connecting',
  });
  const [screens, setScreens] = useState<ScreenDesc[]>([]);
  const [activeView, setActiveView] = useState<'desktop' | 'terminal' | 'split'>(
    ticket.mode === 'terminal' || ticket.mode === 'ssh' ? 'terminal' : 'desktop'
  );
  const [videoPreset, setVideoPreset] = useState<VideoQualityPreset>({
    mode: 'auto',
    fps: 15,
    quality: 60,
    scale: 0.5,
    display: 0,
    enabled: ticket.mode === 'full',
  });
  const [showSettings, setShowSettings] = useState(false);
  const [showClipboard, setShowClipboard] = useState(false);
  const [showHotkeys, setShowHotkeys] = useState(false);
  const [clipText, setClipText] = useState('');
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [usingH264, setUsingH264] = useState(false);

  const clientRef = useRef<RemoteRTCClient | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const termWriterRef = useRef<((bytes: Uint8Array) => void) | null>(null);
  const lastMoveSentRef = useRef<number>(0);

  useEffect(() => {
    const client = new RemoteRTCClient(ticket, {
      onStateChange: (st, detail) => {
        setRoute(st);
        if (detail) setStatusText(detail);
        // Automatically boost quality when direct LAN connection is confirmed!
        if (st === 'lan' && ticket.mode === 'full') {
          const lanBoost: VideoQualityPreset = { mode: 'auto', fps: 28, quality: 82, scale: 0.85, display: 0, enabled: true };
          setVideoPreset(lanBoost);
          client.updateVideoConfig(lanBoost);
        }
      },
      onPeerSysInfo: (sc) => setScreens(sc || []),
      onVideoStream: (stream) => {
        setUsingH264(true);
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          videoRef.current.play().catch(() => {});
        }
      },
      onJpegFrame: (bitmap, w, h) => {
        setUsingH264(false);
        const canvas = canvasRef.current;
        if (canvas) {
          if (canvas.width !== w || canvas.height !== h) {
            canvas.width = w;
            canvas.height = h;
          }
          const ctx = canvas.getContext('2d');
          ctx?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        }
        bitmap.close();
      },
      onVideoStats: (s) => setStats(s),
      onTerminalData: (bytes) => termWriterRef.current?.(bytes),
      onTerminalExit: (code) => {
        const msg = new TextEncoder().encode(`\r\n\x1b[33m[终端已退出, code=${code}]\x1b[0m\r\n`);
        termWriterRef.current?.(msg);
      },
      onError: (err) => setErrorMsg(err),
    });

    clientRef.current = client;
    client.connect();

    return () => {
      client.close();
      clientRef.current = null;
    };
  }, [ticket]);

  const applyVideoPreset = (next: Partial<VideoQualityPreset>) => {
    const merged = { ...videoPreset, ...next };
    setVideoPreset(merged);
    clientRef.current?.updateVideoConfig(merged);
  };

  const getNormalizedCoords = (clientX: number, clientY: number) => {
    const el = usingH264 ? videoRef.current : canvasRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return {
      x: Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)),
      y: Math.min(1, Math.max(0, (clientY - rect.top) / rect.height)),
    };
  };

  const handleMouseMove = (e: React.MouseEvent) => {
    const now = performance.now();
    if (now - lastMoveSentRef.current < 16) return;
    lastMoveSentRef.current = now;
    const pt = getNormalizedCoords(e.clientX, e.clientY);
    if (pt) clientRef.current?.sendMouseMove(pt.x, pt.y);
  };

  const mapButton = (button: number): 'left' | 'middle' | 'right' => {
    if (button === 2) return 'right';
    if (button === 1) return 'middle';
    return 'left';
  };

  const handleMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    (e.currentTarget as HTMLElement).focus();
    const pt = getNormalizedCoords(e.clientX, e.clientY);
    if (pt) clientRef.current?.sendMouseButton(mapButton(e.button), true, pt.x, pt.y);
  };

  const handleMouseUp = (e: React.MouseEvent) => {
    e.preventDefault();
    const pt = getNormalizedCoords(e.clientX, e.clientY);
    if (pt) clientRef.current?.sendMouseButton(mapButton(e.button), false, pt.x, pt.y);
  };

  const handleWheel = (e: React.WheelEvent) => {
    e.preventDefault();
    const dy = e.deltaY > 0 ? -120 : e.deltaY < 0 ? 120 : 0;
    const dx = e.deltaX > 0 ? 120 : e.deltaX < 0 ? -120 : 0;
    clientRef.current?.sendMouseWheel(dx, dy);
  };

  const handleTouchStart = (e: React.TouchEvent) => {
    if (e.touches.length !== 1) return;
    const t = e.touches[0];
    const pt = getNormalizedCoords(t.clientX, t.clientY);
    if (pt) {
      clientRef.current?.sendMouseMove(pt.x, pt.y);
      clientRef.current?.sendMouseButton('left', true, pt.x, pt.y);
    }
  };

  const handleTouchEnd = (e: React.TouchEvent) => {
    const t = e.changedTouches[0];
    if (!t) return;
    const pt = getNormalizedCoords(t.clientX, t.clientY);
    if (pt) clientRef.current?.sendMouseButton('left', false, pt.x, pt.y);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    e.preventDefault();
    clientRef.current?.sendKey(e.code, e.key, true);
  };

  const handleKeyUp = (e: React.KeyboardEvent) => {
    e.preventDefault();
    clientRef.current?.sendKey(e.code, e.key, false);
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

  const routeBadge = () => {
    switch (route) {
      case 'lan':
        return { text: '局域网直连', icon: Zap, cls: 'bg-emerald-500/20 text-emerald-300 border-emerald-400/50' };
      case 'p2p':
        return { text: 'P2P 直连', icon: Wifi, cls: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30' };
      case 'turn':
        return { text: 'ECS 中继', icon: Wifi, cls: 'bg-sky-500/15 text-sky-300 border-sky-500/30' };
      case 'wss-fallback':
        return { text: 'WSS 终端', icon: Wifi, cls: 'bg-violet-500/15 text-violet-300 border-violet-500/30' };
      case 'error':
      case 'disconnected':
        return { text: '已断开', icon: Wifi, cls: 'bg-rose-500/15 text-rose-300 border-rose-500/30' };
      default:
        return { text: '连接中...', icon: Wifi, cls: 'bg-amber-500/15 text-amber-300 border-amber-500/30' };
    }
  };

  const badge = routeBadge();
  const BadgeIcon = badge.icon;
  const isConnected = route === 'lan' || route === 'p2p' || route === 'turn' || route === 'wss-fallback';

  return (
    <div ref={rootRef} className="fixed inset-0 z-40 flex flex-col bg-[#060910] select-none">
      <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-slate-800 bg-[#0d1424] text-xs">
        <div className="flex items-center gap-2.5 min-w-0">
          <button
            onClick={onExit}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 transition shrink-0"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            返回
          </button>

          <div className="min-w-0">
            <div className="font-semibold text-slate-100 truncate">{ticket.device.name}</div>
          </div>

          <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border shrink-0 ${badge.cls}`}>
            <BadgeIcon className="w-3 h-3" />
            {badge.text}
          </span>

          {isConnected && (
            <span className="hidden sm:inline-flex items-center gap-2 text-slate-400 font-mono shrink-0">
              <span>{stats.rttMs ? `${stats.rttMs}ms` : '--'}</span>
              {activeView !== 'terminal' && stats.engine !== 'none' && (
                <>
                  <span>·</span>
                  <span>{stats.engine.toUpperCase()}</span>
                  <span>·</span>
                  <span>{stats.fps} FPS</span>
                </>
              )}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {ticket.device.has_display && (
            <div className="inline-flex rounded-lg bg-slate-900 p-0.5 border border-slate-800">
              <button
                onClick={() => {
                  setActiveView('desktop');
                  if (!videoPreset.enabled) applyVideoPreset({ enabled: true });
                }}
                className={`inline-flex items-center gap-1 px-2 py-1 rounded-md transition ${
                  activeView === 'desktop' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:text-white'
                }`}
              >
                <Monitor className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">桌面</span>
              </button>
              <button
                onClick={() => setActiveView('terminal')}
                className={`inline-flex items-center gap-1 px-2 py-1 rounded-md transition ${
                  activeView === 'terminal' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:text-white'
                }`}
              >
                <Terminal className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">终端/SSH</span>
              </button>
              <button
                onClick={() => {
                  setActiveView('split');
                  if (!videoPreset.enabled) applyVideoPreset({ enabled: true });
                }}
                className={`hidden md:inline-flex items-center gap-1 px-2 py-1 rounded-md transition ${
                  activeView === 'split' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:text-white'
                }`}
              >
                分屏
              </button>
            </div>
          )}

          {activeView !== 'terminal' && (
            <>
              <button
                onClick={() => {
                  setShowHotkeys(!showHotkeys);
                  setShowClipboard(false);
                  setShowSettings(false);
                }}
                className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 transition"
                title="组合键"
              >
                <Keyboard className="w-4 h-4" />
              </button>
              <button
                onClick={() => {
                  setShowClipboard(!showClipboard);
                  setShowHotkeys(false);
                  setShowSettings(false);
                }}
                className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 transition"
                title="发送剪贴板文本"
              >
                <Clipboard className="w-4 h-4" />
              </button>
              <button
                onClick={() => {
                  setShowSettings(!showSettings);
                  setShowHotkeys(false);
                  setShowClipboard(false);
                }}
                className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 transition"
                title="画质与屏幕设置"
              >
                <Sliders className="w-4 h-4" />
              </button>
            </>
          )}

          <button
            onClick={toggleFullscreen}
            className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 transition"
            title="全屏"
          >
            {isFullscreen ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
          </button>
        </div>
      </div>

      {showHotkeys && (
        <div className="absolute right-3 top-12 z-50 w-60 rounded-xl border border-slate-700 bg-[#111929] p-3 shadow-2xl space-y-2">
          <div className="flex items-center justify-between text-xs font-medium text-slate-300">
            <span>发送系统组合键</span>
            <button onClick={() => setShowHotkeys(false)}>
              <X className="w-3.5 h-3.5 text-slate-400" />
            </button>
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            {[
              { label: 'Win / Cmd', keys: ['win'] },
              { label: 'Alt + Tab', keys: ['alt', 'tab'] },
              { label: 'Win + D', keys: ['win', 'd'] },
              { label: 'Win + L 锁屏', keys: ['win', 'l'] },
              { label: 'Ctrl + C', keys: ['ctrl', 'c'] },
              { label: 'Ctrl + V', keys: ['ctrl', 'v'] },
              { label: 'Alt + F4', keys: ['alt', 'f4'] },
              { label: 'Esc', keys: ['esc'] },
            ].map((hk) => (
              <button
                key={hk.label}
                onClick={() => {
                  clientRef.current?.sendHotkey(hk.keys);
                  setShowHotkeys(false);
                }}
                className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-sky-600 text-slate-200 hover:text-white text-xs transition"
              >
                {hk.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {showClipboard && (
        <div className="absolute right-3 top-12 z-50 w-72 rounded-xl border border-slate-700 bg-[#111929] p-3 shadow-2xl space-y-2">
          <div className="flex items-center justify-between text-xs font-medium text-slate-300">
            <span>写入远端剪贴板</span>
            <button onClick={() => setShowClipboard(false)}>
              <X className="w-3.5 h-3.5 text-slate-400" />
            </button>
          </div>
          <textarea
            rows={3}
            value={clipText}
            onChange={(e) => setClipText(e.target.value)}
            placeholder="输入要发送到远端剪贴板的文本..."
            className="w-full rounded-lg border border-slate-700 bg-slate-950 p-2 text-xs text-slate-100 focus:border-sky-500 focus:outline-none"
          />
          <button
            onClick={() => {
              if (clipText) {
                clientRef.current?.sendClipboard(clipText);
                setShowClipboard(false);
              }
            }}
            className="w-full inline-flex items-center justify-center gap-1.5 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-xs font-medium"
          >
            <Send className="w-3.5 h-3.5" />
            同步到远端
          </button>
        </div>
      )}

      {showSettings && (
        <div className="absolute right-3 top-12 z-50 w-76 rounded-xl border border-slate-700 bg-[#111929] p-3.5 shadow-2xl space-y-3 text-xs">
          <div className="flex items-center justify-between font-medium text-slate-200">
            <span>画面与显示器设置</span>
            <button onClick={() => setShowSettings(false)}>
              <X className="w-3.5 h-3.5 text-slate-400" />
            </button>
          </div>

          {screens.length > 1 && (
            <div>
              <label className="block text-slate-400 mb-1">切换显示器</label>
              <div className="flex flex-wrap gap-1.5">
                {screens.map((sc) => (
                  <button
                    key={sc.index}
                    onClick={() => applyVideoPreset({ display: sc.index })}
                    className={`px-2.5 py-1 rounded-lg border ${
                      videoPreset.display === sc.index
                        ? 'bg-sky-600 border-sky-500 text-white'
                        : 'bg-slate-800 border-slate-700 text-slate-300'
                    }`}
                  >
                    屏 {sc.index + 1} ({sc.width}×{sc.height})
                  </button>
                ))}
              </div>
            </div>
          )}

          <div>
            <label className="block text-slate-400 mb-1">清晰度档位</label>
            <div className="grid grid-cols-2 gap-1.5">
              {[
                { label: '省流 (10fps)', fps: 10, quality: 45, scale: 0.45 },
                { label: '均衡 (15fps)', fps: 15, quality: 60, scale: 0.65 },
                { label: '高清 (24fps)', fps: 24, quality: 78, scale: 0.85 },
                { label: '⚡ 内网极速 (30fps)', fps: 30, quality: 88, scale: 1.0 },
              ].map((p) => (
                <button
                  key={p.label}
                  onClick={() => applyVideoPreset({ fps: p.fps, quality: p.quality, scale: p.scale })}
                  className={`py-1.5 px-2 rounded-lg border ${
                    videoPreset.fps === p.fps
                      ? 'bg-sky-600 border-sky-500 text-white'
                      : 'bg-slate-800 border-slate-700 text-slate-300'
                  }`}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="block text-slate-400 mb-1">编码引擎</label>
            <div className="grid grid-cols-3 gap-1.5">
              {(['auto', 'h264', 'jpeg'] as const).map((m) => (
                <button
                  key={m}
                  onClick={() => applyVideoPreset({ mode: m })}
                  className={`py-1 rounded-lg border uppercase ${
                    videoPreset.mode === m
                      ? 'bg-sky-600 border-sky-500 text-white'
                      : 'bg-slate-800 border-slate-700 text-slate-300'
                  }`}
                >
                  {m}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      <div className="flex-1 min-h-0 flex flex-col md:flex-row relative">
        {errorMsg && (
          <div className="absolute top-3 left-1/2 -translate-x-1/2 z-30 rounded-xl border border-rose-500/50 bg-rose-950/90 px-4 py-2 text-xs text-rose-200 shadow-lg">
            {errorMsg}
          </div>
        )}

        {activeView !== 'terminal' && (
          <div
            tabIndex={0}
            onMouseMove={handleMouseMove}
            onMouseDown={handleMouseDown}
            onMouseUp={handleMouseUp}
            onWheel={handleWheel}
            onContextMenu={(e) => e.preventDefault()}
            onKeyDown={handleKeyDown}
            onKeyUp={handleKeyUp}
            onTouchStart={handleTouchStart}
            onTouchEnd={handleTouchEnd}
            className={`${
              activeView === 'split' ? 'flex-1 md:w-3/5 border-b md:border-b-0 md:border-r border-slate-800' : 'flex-1'
            } relative flex items-center justify-center bg-black overflow-hidden outline-none cursor-crosshair`}
          >
            {!isConnected && (
              <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/70 z-20 gap-3">
                <div className="w-8 h-8 rounded-full border-2 border-sky-500 border-t-transparent animate-spin" />
                <div className="text-sm text-slate-200">{statusText}</div>
              </div>
            )}

            <video
              ref={videoRef}
              autoPlay
              playsInline
              muted
              className={`max-w-full max-h-full object-contain ${usingH264 ? 'block' : 'hidden'}`}
            />
            <canvas
              ref={canvasRef}
              className={`max-w-full max-h-full object-contain ${usingH264 ? 'hidden' : 'block'}`}
            />
          </div>
        )}

        {(activeView === 'terminal' || activeView === 'split') && (
          <div
            className={
              activeView === 'split'
                ? 'h-72 md:h-auto md:w-2/5 min-w-0 min-h-0 overflow-hidden'
                : 'flex-1 w-full min-w-0 min-h-0 overflow-hidden'
            }
          >
            <RemoteTerminal
              client={clientRef.current}
              connected={isConnected}
              defaultSSHMode={ticket.mode === 'ssh'}
              defaultSSHPort={ticket.device.ssh_port || 22}
              onRegisterWriter={(writer) => {
                termWriterRef.current = writer;
              }}
            />
          </div>
        )}
      </div>
    </div>
  );
};
