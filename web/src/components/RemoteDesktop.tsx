import React, { Suspense, useEffect, useRef, useState } from 'react';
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
  ExternalLink,
  Unlock,
  Crosshair,
  Copy,
  Check,
  Laptop,
} from 'lucide-react';
import { ConnectTicketResponse, ScreenDesc } from '../types';
import { ConnectionRoute, RemoteRTCClient, VideoQualityPreset, VideoStats } from '../lib/rtcClient';

const RemoteTerminal = React.lazy(() =>
  import('./RemoteTerminal').then((m) => ({ default: m.RemoteTerminal }))
);

interface Props {
  ticket: ConnectTicketResponse;
  initialDisplay?: number;
  onExit: () => void;
}

export const RemoteDesktop: React.FC<Props> = ({ ticket, initialDisplay = 0, onExit }) => {
  const [route, setRoute] = useState<ConnectionRoute>('connecting');
  const [statusText, setStatusText] = useState('正在初始化连接...');
  const [errorMsg, setErrorMsg] = useState('');
  const [stats, setStats] = useState<VideoStats>({
    engine: 'none',
    width: 0,
    height: 0,
    fps: 0,
    rttMs: 0,
    bitrateMbps: 0,
    throughputKBps: 0,
    totalMB: 0,
    route: 'connecting',
  });
  const [screens, setScreens] = useState<ScreenDesc[]>(ticket.device.screens || []);
  const [activeView, setActiveView] = useState<'desktop' | 'terminal' | 'split'>(
    ticket.mode === 'terminal' || ticket.mode === 'ssh' ? 'terminal' : 'desktop'
  );

  // Separate persistent video/display profiles for LAN vs WAN (auto-restored on next connect!)
  const loadSavedProfile = (netKind: 'lan' | 'wan') => {
    try {
      const raw = localStorage.getItem(`cf_remote_video_profile_${netKind}`);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  };
  const saveProfile = (netKind: 'lan' | 'wan', cfg: VideoQualityPreset, fit: 'fit' | 'fill' | 'actual') => {
    try {
      localStorage.setItem(
        `cf_remote_video_profile_${netKind}`,
        JSON.stringify({
          mode: cfg.mode,
          fps: cfg.fps,
          quality: cfg.quality,
          scale: cfg.scale,
          displayFit: fit,
        })
      );
    } catch {}
  };

  const [videoPreset, setVideoPreset] = useState<VideoQualityPreset>({
    mode: 'auto',
    fps: 30,
    quality: 75,
    scale: 0.75,
    display: initialDisplay,
    enabled: ticket.mode === 'full',
  });
  const videoPresetRef = useRef<VideoQualityPreset>(videoPreset);
  videoPresetRef.current = videoPreset;
  const activeNetKindRef = useRef<'lan' | 'wan' | null>(null);
  const [activeNetKind, setActiveNetKind] = useState<'lan' | 'wan'>('wan');
  const [showStatsOverlay, setShowStatsOverlay] = useState<boolean>(true);

  // Input control capture / release state (hotkey: Ctrl + Alt + Q)
  const [controlCaptured, setControlCaptured] = useState<boolean>(ticket.mode === 'full');
  const controlCapturedRef = useRef<boolean>(controlCaptured);
  controlCapturedRef.current = controlCaptured;

  // Mobile / Touch control state (Touchpad mode with virtual cursor vs Direct touch mode)
  const isTouchDevice = typeof window !== 'undefined' && ('ontouchstart' in window || navigator.maxTouchPoints > 0);
  const [touchMode, setTouchMode] = useState<'touchpad' | 'direct'>('touchpad');
  const [showMobileBar, setShowMobileBar] = useState<boolean>(isTouchDevice);
  const [mobileKbText, setMobileKbText] = useState('');
  const [showMobileKb, setShowMobileKb] = useState(false);
  const [virtualCursor, setVirtualCursor] = useState<{ x: number; y: number }>({ x: 0.5, y: 0.5 });
  const virtualCursorRef = useRef<{ x: number; y: number }>({ x: 0.5, y: 0.5 });
  const touchStateRef = useRef<{
    count: number;
    startTime: number;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    moved: number;
    dragging: boolean;
    longPressTimer: number | null;
    lastTapTime: number;
  }>({
    count: 0,
    startTime: 0,
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0,
    moved: 0,
    dragging: false,
    longPressTimer: null,
    lastTapTime: 0,
  });

  const [showSettings, setShowSettings] = useState(false);
  const [showClipboard, setShowClipboard] = useState(false);
  const [showHotkeys, setShowHotkeys] = useState(false);
  const [showNativeRemote, setShowNativeRemote] = useState(false);
  const [copiedKey, setCopiedKey] = useState('');
  const [clipText, setClipText] = useState('');
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [usingH264, setUsingH264] = useState(false);

  // Viewport display fit mode: 'fit' (100% complete aspect ratio, no top/bottom clip), 'fill' (stretch fill), 'actual' (1:1 native pixels)
  const [displayFit, setDisplayFit] = useState<'fit' | 'fill' | 'actual'>('fit');
  const displayFitRef = useRef<'fit' | 'fill' | 'actual'>('fit');
  displayFitRef.current = displayFit;
  const [frameSize, setFrameSize] = useState<{ w: number; h: number }>(() => {
    const sc = ticket.device.screens?.[initialDisplay] || ticket.device.screens?.[0];
    return { w: sc?.width || 1920, h: sc?.height || 1080 };
  });
  const [paneSize, setPaneSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });

  // Auto-hide top HUD in desktop mode (default hidden; reveal via Ctrl+Alt+H or top pill)
  const [hudVisible, setHudVisible] = useState<boolean>(ticket.mode !== 'full');
  const [hudPinned, setHudPinned] = useState<boolean>(ticket.mode !== 'full');
  const hudVisibleRef = useRef<boolean>(hudVisible);
  hudVisibleRef.current = hudVisible;

  const clientRef = useRef<RemoteRTCClient | null>(null);
  const [rtcClient, setRtcClient] = useState<RemoteRTCClient | null>(null);
  const suppressedKeyCodesRef = useRef<Set<string>>(new Set());
  const rootRef = useRef<HTMLDivElement | null>(null);
  const desktopPaneRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const termWriterRef = useRef<((bytes: Uint8Array) => void) | null>(null);
  const lastMoveSentRef = useRef<number>(0);

  const releaseRemoteModifiers = () => {
    const c = clientRef.current;
    if (!c) return;
    c.sendKey('ControlLeft', 'Control', false);
    c.sendKey('ControlRight', 'Control', false);
    c.sendKey('AltLeft', 'Alt', false);
    c.sendKey('AltRight', 'Alt', false);
    c.sendKey('ShiftLeft', 'Shift', false);
    c.sendKey('MetaLeft', 'Meta', false);
  };

  const toggleCaptureControl = (force?: boolean) => {
    const next = force !== undefined ? force : !controlCapturedRef.current;
    setControlCaptured(next);
    if (!next) {
      releaseRemoteModifiers();
      desktopPaneRef.current?.blur();
      if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
        setIsFullscreen(false);
      }
    } else {
      setTimeout(() => desktopPaneRef.current?.focus(), 20);
    }
  };

  // Global capture-phase shortcuts:
  // - Ctrl + Alt + Q: release / recapture remote control
  // - Ctrl + Alt + H: toggle floating top control bar (HUD)
  useEffect(() => {
    const onGlobalKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.altKey && (e.code === 'KeyQ' || e.key.toLowerCase() === 'q')) {
        e.preventDefault();
        e.stopPropagation();
        suppressedKeyCodesRef.current.add(e.code || 'KeyQ');
        toggleCaptureControl();
      } else if (e.ctrlKey && e.altKey && (e.code === 'KeyH' || e.key.toLowerCase() === 'h')) {
        e.preventDefault();
        e.stopPropagation();
        suppressedKeyCodesRef.current.add(e.code || 'KeyH');
        setHudVisible((v) => !v);
      }
    };
    window.addEventListener('keydown', onGlobalKeyDown, true);
    return () => window.removeEventListener('keydown', onGlobalKeyDown, true);
  }, []);

  // Keep fullscreen state synced with Esc and clear any pending touch long-press timer on unmount
  useEffect(() => {
    const onFsChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFsChange);
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange);
      if (touchStateRef.current.longPressTimer) {
        window.clearTimeout(touchStateRef.current.longPressTimer);
        touchStateRef.current.longPressTimer = null;
      }
    };
  }, []);

  // Track exact viewport pane dimensions so 'fit' mode never clips top/bottom and preserves pixel-accurate coordinates
  useEffect(() => {
    const el = desktopPaneRef.current;
    if (!el) return;
    const update = () => {
      setPaneSize({ w: el.clientWidth, h: el.clientHeight });
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [activeView]);

  useEffect(() => {
    const client = new RemoteRTCClient(ticket, {
      onStateChange: (st, detail) => {
        setRoute(st);
        if (detail) setStatusText(detail);

        if (st === 'lan' || st === 'p2p' || st === 'turn') {
          const netKind: 'lan' | 'wan' = st === 'lan' ? 'lan' : 'wan';
          setActiveNetKind(netKind);
          if (ticket.mode === 'full' && activeNetKindRef.current !== netKind) {
            activeNetKindRef.current = netKind;
            const cur = videoPresetRef.current;
            const saved = loadSavedProfile(netKind);
            const applied: VideoQualityPreset = saved
              ? {
                  ...cur,
                  mode: saved.mode || 'auto',
                  fps: saved.fps || (netKind === 'lan' ? 60 : 24),
                  quality: saved.quality || (netKind === 'lan' ? 85 : 65),
                  scale: saved.scale || (netKind === 'lan' ? 0.85 : 0.65),
                  display: cur.display,
                  enabled: true,
                }
              : netKind === 'lan'
              ? { ...cur, fps: 60, quality: 85, scale: 0.85, display: cur.display, enabled: true }
              : { ...cur, fps: 24, quality: 65, scale: 0.65, display: cur.display, enabled: true };
            if (saved?.displayFit) {
              setDisplayFit(saved.displayFit);
            }
            setVideoPreset(applied);
            client.updateVideoConfig(applied);
          }
        }
      },
      onPeerSysInfo: (sc) => {
        if (sc && sc.length > 0) setScreens(sc);
      },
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
            setFrameSize({ w, h });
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
    setRtcClient(client);
    client.connect();

    return () => {
      client.close();
      clientRef.current = null;
      setRtcClient(null);
    };
  }, [ticket]);

  const applyVideoPreset = (next: Partial<VideoQualityPreset>) => {
    const merged = { ...videoPresetRef.current, ...next };
    setVideoPreset(merged);
    clientRef.current?.updateVideoConfig(merged);
    if (activeNetKindRef.current) {
      saveProfile(activeNetKindRef.current, merged, displayFitRef.current);
    }
  };

  const applyDisplayFit = (nextFit: 'fit' | 'fill' | 'actual') => {
    setDisplayFit(nextFit);
    if (activeNetKindRef.current) {
      saveProfile(activeNetKindRef.current, videoPresetRef.current, nextFit);
    }
  };

  const openDisplayInNewWindow = (displayIdx: number) => {
    const url = new URL(`/session/desktop/${encodeURIComponent(ticket.device.id)}`, window.location.origin);
    url.searchParams.set('display', String(displayIdx));
    window.open(url.toString(), '_blank');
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
    if (!controlCapturedRef.current) return;
    const now = performance.now();
    // 125Hz responsive mouse polling (8ms), backing off only if control channel buffer builds up
    const minInterval = (clientRef.current?.getControlBufferedAmount() || 0) > 4096 ? 24 : 8;
    if (now - lastMoveSentRef.current < minInterval) return;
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
    if (!controlCapturedRef.current) {
      toggleCaptureControl(true);
      return;
    }
    desktopPaneRef.current?.focus();
    const pt = getNormalizedCoords(e.clientX, e.clientY);
    if (pt) clientRef.current?.sendMouseButton(mapButton(e.button), true, pt.x, pt.y);
  };

  const handleMouseUp = (e: React.MouseEvent) => {
    if (!controlCapturedRef.current) return;
    e.preventDefault();
    const pt = getNormalizedCoords(e.clientX, e.clientY);
    if (pt) clientRef.current?.sendMouseButton(mapButton(e.button), false, pt.x, pt.y);
  };

  const handleWheel = (e: React.WheelEvent) => {
    if (!controlCapturedRef.current) return;
    e.preventDefault();
    const dy = e.deltaY > 0 ? -120 : e.deltaY < 0 ? 120 : 0;
    const dx = e.deltaX > 0 ? 120 : e.deltaX < 0 ? -120 : 0;
    clientRef.current?.sendMouseWheel(dx, dy);
  };

  const updateVirtualCursor = (nx: number, ny: number) => {
    const cx = Math.min(1, Math.max(0, nx));
    const cy = Math.min(1, Math.max(0, ny));
    virtualCursorRef.current = { x: cx, y: cy };
    setVirtualCursor({ x: cx, y: cy });
    clientRef.current?.sendMouseMove(cx, cy);
  };

  const handleTouchStart = (e: React.TouchEvent) => {
    if (!controlCapturedRef.current) return;
    setShowMobileBar(true);
    const ts = touchStateRef.current;
    if (ts.longPressTimer) {
      window.clearTimeout(ts.longPressTimer);
      ts.longPressTimer = null;
    }

    ts.count = e.touches.length;
    ts.startTime = performance.now();
    ts.moved = 0;

    if (e.touches.length === 1) {
      const t = e.touches[0];
      ts.startX = t.clientX;
      ts.startY = t.clientY;
      ts.lastX = t.clientX;
      ts.lastY = t.clientY;

      if (touchMode === 'direct') {
        const pt = getNormalizedCoords(t.clientX, t.clientY);
        if (pt) {
          updateVirtualCursor(pt.x, pt.y);
          clientRef.current?.sendMouseButton('left', true, pt.x, pt.y);
          ts.dragging = true;
          ts.longPressTimer = window.setTimeout(() => {
            if (ts.moved < 10) {
              clientRef.current?.sendMouseButton('left', false, pt.x, pt.y);
              clientRef.current?.sendMouseButton('right', true, pt.x, pt.y);
              clientRef.current?.sendMouseButton('right', false, pt.x, pt.y);
              ts.dragging = false;
            }
          }, 520);
        }
      } else {
        // Touchpad mode: double-tap and hold starts left-button drag!
        if (ts.startTime - ts.lastTapTime < 280) {
          const cur = virtualCursorRef.current;
          clientRef.current?.sendMouseButton('left', true, cur.x, cur.y);
          ts.dragging = true;
        }
      }
    } else if (e.touches.length === 2) {
      if (ts.dragging) {
        const cur = virtualCursorRef.current;
        clientRef.current?.sendMouseButton('left', false, cur.x, cur.y);
        ts.dragging = false;
      }
      const midX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
      const midY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
      ts.startX = midX;
      ts.startY = midY;
      ts.lastX = midX;
      ts.lastY = midY;
    }
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    if (!controlCapturedRef.current) return;
    const ts = touchStateRef.current;
    const el = usingH264 ? videoRef.current : canvasRef.current;
    const rect = el?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return;

    if (e.touches.length === 1) {
      const t = e.touches[0];
      const dx = t.clientX - ts.lastX;
      const dy = t.clientY - ts.lastY;
      ts.moved += Math.hypot(dx, dy);
      ts.lastX = t.clientX;
      ts.lastY = t.clientY;

      if (ts.moved > 10 && ts.longPressTimer) {
        window.clearTimeout(ts.longPressTimer);
        ts.longPressTimer = null;
      }

      if (touchMode === 'direct') {
        const pt = getNormalizedCoords(t.clientX, t.clientY);
        if (pt) updateVirtualCursor(pt.x, pt.y);
      } else {
        // Touchpad relative movement with comfortable 1.45x pointer acceleration
        const cur = virtualCursorRef.current;
        const sens = 1.45;
        updateVirtualCursor(cur.x + (dx * sens) / rect.width, cur.y + (dy * sens) / rect.height);
      }
    } else if (e.touches.length === 2) {
      const midX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
      const midY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
      const dx = midX - ts.lastX;
      const dy = midY - ts.lastY;
      ts.moved += Math.hypot(dx, dy);
      ts.lastX = midX;
      ts.lastY = midY;
      if (Math.abs(dy) > 3) {
        clientRef.current?.sendMouseWheel(0, dy > 0 ? 120 : -120);
      }
    }
  };

  const handleTouchEnd = (e: React.TouchEvent) => {
    if (!controlCapturedRef.current) return;
    const ts = touchStateRef.current;
    if (ts.longPressTimer) {
      window.clearTimeout(ts.longPressTimer);
      ts.longPressTimer = null;
    }

    const elapsed = performance.now() - ts.startTime;
    const cur = virtualCursorRef.current;

    if (ts.dragging && e.touches.length === 0) {
      clientRef.current?.sendMouseButton('left', false, cur.x, cur.y);
      ts.dragging = false;
      return;
    }

    if (touchMode === 'touchpad' && e.touches.length === 0 && elapsed < 260 && ts.moved < 12) {
      if (ts.count >= 2) {
        // 2-finger tap -> Right click
        clientRef.current?.sendMouseButton('right', true, cur.x, cur.y);
        clientRef.current?.sendMouseButton('right', false, cur.x, cur.y);
      } else {
        // 1-finger tap -> Left click at virtual cursor
        clientRef.current?.sendMouseButton('left', true, cur.x, cur.y);
        clientRef.current?.sendMouseButton('left', false, cur.x, cur.y);
        ts.lastTapTime = performance.now();
      }
    }
  };

  const sendMobileText = (e: React.FormEvent) => {
    e.preventDefault();
    if (!mobileKbText) return;
    // ASCII text can be typed key-by-key; Unicode/Chinese uses clipboard sync + Cmd/Ctrl+V!
    if (/^[\x20-\x7e]+$/.test(mobileKbText)) {
      for (const ch of mobileKbText) {
        clientRef.current?.sendKey('', ch, true);
        clientRef.current?.sendKey('', ch, false);
      }
    } else {
      clientRef.current?.sendClipboard(mobileKbText);
      const pasteKeys = ticket.device.os === 'darwin' ? ['meta', 'v'] : ['ctrl', 'v'];
      setTimeout(() => clientRef.current?.sendHotkey(pasteKeys), 120);
    }
    setMobileKbText('');
    setShowMobileKb(false);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (!controlCapturedRef.current) return;
    if (
      e.ctrlKey &&
      e.altKey &&
      (e.code === 'KeyQ' || e.code === 'KeyH' || e.key.toLowerCase() === 'q' || e.key.toLowerCase() === 'h')
    ) {
      return;
    }
    e.preventDefault();
    clientRef.current?.sendKey(e.code, e.key, true);
  };

  const handleKeyUp = (e: React.KeyboardEvent) => {
    if (!controlCapturedRef.current) return;
    if (
      suppressedKeyCodesRef.current.delete(e.code) ||
      (e.ctrlKey &&
        e.altKey &&
        (e.code === 'KeyQ' || e.code === 'KeyH' || e.key.toLowerCase() === 'q' || e.key.toLowerCase() === 'h'))
    ) {
      e.preventDefault();
      return;
    }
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

  const copyCmd = async (k: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(k);
      setTimeout(() => setCopiedKey(''), 1800);
    } catch {}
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
  const deviceHost = ticket.device.slug ? `r-${ticket.device.slug}.b1uegrey.xyz` : ticket.device.id;

  const closeAllPopovers = () => {
    setShowSettings(false);
    setShowClipboard(false);
    setShowHotkeys(false);
    setShowNativeRemote(false);
  };

  // Compute exact display frame box style so 'fit' shows 100% of screen without top/bottom clipping
  const frameBoxStyle: React.CSSProperties = (() => {
    const fw = frameSize.w || 1920;
    const fh = frameSize.h || 1080;
    if (displayFit === 'fill') {
      return { width: '100%', height: '100%' };
    }
    if (displayFit === 'actual') {
      return { width: `${fw}px`, height: `${fh}px`, flexShrink: 0 };
    }
    if (paneSize.w > 0 && paneSize.h > 0) {
      const ratio = Math.min(paneSize.w / fw, paneSize.h / fh);
      return {
        width: `${Math.max(1, Math.floor(fw * ratio))}px`,
        height: `${Math.max(1, Math.floor(fh * ratio))}px`,
      };
    }
    return { width: '100%', height: '100%' };
  })();

  const effectiveHudShown = activeView === 'terminal' || hudPinned || hudVisible || showSettings || showClipboard || showHotkeys || showNativeRemote;

  return (
    <div ref={rootRef} className="fixed inset-0 z-40 flex flex-col bg-[#060910] select-none overflow-hidden">
      {/* Subtle top-center pull-tab when HUD is hidden (click or press Ctrl+Alt+H to reveal) */}
      {!effectiveHudShown && (
        <button
          onClick={() => setHudVisible(true)}
          title="点击或按 Ctrl + Alt + H 唤出顶部控制栏"
          className="fixed top-0 left-1/2 -translate-x-1/2 z-40 group px-4 py-1 rounded-b-xl bg-slate-900/55 hover:bg-slate-900/95 border-x border-b border-slate-700/50 text-[10px] text-slate-300/75 hover:text-white backdrop-blur transition-all flex items-center gap-1.5"
        >
          <span className="w-6 h-1 rounded-full bg-slate-400/70 group-hover:bg-sky-400 transition" />
          <span className="hidden group-hover:inline">Ctrl+Alt+H 呼出控制栏</span>
        </button>
      )}

      {/* Top Control HUD (floats over desktop when auto-hide is enabled so screen height stays 100%) */}
      {effectiveHudShown && (
        <div
          className={`${
            activeView !== 'terminal' && !hudPinned
              ? 'absolute top-0 inset-x-0 z-40 bg-[#0d1424]/92 backdrop-blur-md shadow-2xl'
              : 'relative bg-[#0d1424]'
          } flex items-center justify-between gap-2 px-3 py-2 border-b border-slate-800 text-xs overflow-x-auto`}
        >
        <div className="flex items-center gap-2 shrink-0">
          <button
            onClick={onExit}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 transition"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            返回
          </button>

          <div className="font-semibold text-slate-100 max-w-[120px] truncate">{ticket.device.name}</div>

          <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border ${badge.cls}`}>
            <BadgeIcon className="w-3 h-3" />
            {badge.text}
          </span>

          {/* Direct multi-monitor switcher + open monitor in new tab/window */}
          {activeView !== 'terminal' && screens.length > 1 && (
            <div className="inline-flex items-center gap-1 rounded-lg bg-slate-900/90 p-0.5 border border-slate-700/80">
              {screens.map((sc) => (
                <div key={sc.index} className="inline-flex items-center">
                  <button
                    onClick={() => applyVideoPreset({ display: sc.index })}
                    className={`px-2 py-1 rounded-l-md text-[11px] font-medium transition ${
                      videoPreset.display === sc.index
                        ? 'bg-sky-600 text-white'
                        : 'text-slate-300 hover:bg-slate-800'
                    }`}
                    title={`切换到显示器 ${sc.index + 1} (${sc.width}×${sc.height})`}
                  >
                    屏{sc.index + 1}
                  </button>
                  <button
                    onClick={() => openDisplayInNewWindow(sc.index)}
                    className={`px-1 py-1 rounded-r-md transition border-l border-slate-700/60 ${
                      videoPreset.display === sc.index
                        ? 'bg-sky-700 hover:bg-sky-500 text-white'
                        : 'text-slate-400 hover:bg-slate-800 hover:text-white'
                    }`}
                    title={`在新窗口中同时打开屏 ${sc.index + 1}（可多屏并行显示）`}
                  >
                    <ExternalLink className="w-3 h-3" />
                  </button>
                </div>
              ))}
            </div>
          )}

          {isConnected && (
            <span className="inline-flex items-center gap-1.5 text-slate-300 font-mono text-[11px] px-2 py-0.5 rounded bg-slate-900/90 border border-slate-800">
              <span className="text-emerald-300">{stats.rttMs ? `${stats.rttMs}ms` : '--'}</span>
              {activeView !== 'terminal' && stats.engine !== 'none' && (
                <>
                  <span className="text-slate-600">·</span>
                  <span className="text-sky-300">{stats.fps}fps</span>
                  <span className="text-slate-600">·</span>
                  <span className="text-amber-300">
                    {stats.bitrateMbps >= 1
                      ? `${stats.bitrateMbps.toFixed(1)}Mbps`
                      : `${stats.throughputKBps}KB/s`}
                  </span>
                  <span className="hidden xl:inline text-slate-500">
                    ({(stats.throughputKBps / 1024).toFixed(2)}MB/s · 累计{stats.totalMB}MB · {stats.engine})
                  </span>
                </>
              )}
            </span>
          )}
        </div>

        {/* Right tools */}
        <div className="flex items-center gap-1.5 shrink-0">
          {/* Capture / Release Control button (Ctrl+Alt+Q) */}
          {activeView !== 'terminal' && (
            <button
              onClick={() => toggleCaptureControl()}
              className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border text-[11px] font-medium transition ${
                controlCaptured
                  ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25'
                  : 'border-amber-500/40 bg-amber-500/15 text-amber-300 hover:bg-amber-500/25'
              }`}
              title="快捷键 Ctrl + Alt + Q 随时脱离或重新接管远端键鼠控制"
            >
              {controlCaptured ? (
                <>
                  <Crosshair className="w-3.5 h-3.5" />
                  <span className="hidden xl:inline">控制中 (Ctrl+Alt+Q 脱离)</span>
                  <span className="xl:hidden">控制中</span>
                </>
              ) : (
                <>
                  <Unlock className="w-3.5 h-3.5" />
                  <span>已脱离</span>
                </>
              )}
            </button>
          )}

          {/* Display fit switcher (fit / fill / 1:1) */}
          {activeView !== 'terminal' && (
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
                    displayFit === m.id ? 'bg-sky-600 text-white' : 'text-slate-400 hover:text-white'
                  }`}
                  title={
                    m.id === 'fit'
                      ? '按比例完整显示整个画面（不裁切上下边缘）'
                      : m.id === 'fill'
                      ? '拉伸铺满整个浏览器窗口'
                      : '按远端原始分辨率 1:1 像素显示（支持滚动查看）'
                  }
                >
                  {m.label}
                </button>
              ))}
            </div>
          )}

          {/* Direct Quality / FPS pill */}
          {activeView !== 'terminal' && (
            <button
              onClick={() => {
                const next = !showSettings;
                closeAllPopovers();
                setShowSettings(next);
              }}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700/80 transition"
              title="调节帧率、画质与缩放比例"
            >
              <Sliders className="w-3.5 h-3.5 text-sky-400" />
              <span className="font-mono text-[11px]">
                {videoPreset.fps}fps · {videoPreset.quality}%
              </span>
            </button>
          )}

          {/* View mode switcher */}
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

          {/* Native OS Remote (RDP / VNC) button */}
          <button
            onClick={() => {
              const next = !showNativeRemote;
              closeAllPopovers();
              setShowNativeRemote(next);
            }}
            className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 transition"
            title="使用系统自带远程桌面（Windows RDP 3389 / macOS 屏幕共享 VNC 5900）"
          >
            <Laptop className="w-3.5 h-3.5 text-violet-400" />
            <span className="hidden md:inline text-[11px]">系统原生远程</span>
          </button>

          {activeView !== 'terminal' && (
            <>
              <button
                onClick={() => {
                  const next = !showHotkeys;
                  closeAllPopovers();
                  setShowHotkeys(next);
                }}
                className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 transition"
                title="发送组合键"
              >
                <Keyboard className="w-4 h-4" />
              </button>
              <button
                onClick={() => {
                  const next = !showClipboard;
                  closeAllPopovers();
                  setShowClipboard(next);
                }}
                className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 transition"
                title="发送剪贴板文本"
              >
                <Clipboard className="w-4 h-4" />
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

          {activeView !== 'terminal' && (
            <button
              onClick={() => {
                if (hudPinned) {
                  setHudPinned(false);
                  setHudVisible(false);
                  closeAllPopovers();
                } else {
                  setHudVisible(false);
                  closeAllPopovers();
                }
              }}
              className="px-2 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-[11px] transition"
              title="隐藏顶栏（按 Ctrl + Alt + H 随时唤出）"
            >
              隐藏
            </button>
          )}
        </div>
      </div>
      )}

      {/* Popover: Native OS Remote (RDP 3389 / VNC 5900) */}
      {showNativeRemote && (
        <div className="absolute right-3 top-12 z-50 w-96 max-w-[94vw] rounded-xl border border-slate-700 bg-[#111929] p-4 shadow-2xl space-y-3 text-xs">
          <div className="flex items-center justify-between font-medium text-white">
            <span>系统自带原生远程（RDP / VNC 隧道）</span>
            <button onClick={() => setShowNativeRemote(false)}>
              <X className="w-4 h-4 text-slate-400" />
            </button>
          </div>
          <p className="text-[11px] text-slate-400 leading-relaxed">
            无需录屏，直接透传系统原生协议（同局域网自动千兆 TCP 直连，异地自动走 WSS 加密隧道）：
          </p>

          <div className="space-y-2">
            {ticket.device.os !== 'darwin' && (
              <div className="rounded-lg border border-sky-500/30 bg-slate-950/80 p-2.5 space-y-1.5">
                <div className="flex items-center justify-between text-[11px] text-sky-300 font-medium">
                  <span>Windows / Linux 原生远程桌面 (RDP 3389)</span>
                  <button
                    onClick={() => copyCmd('rdp', `remote-agent tcp-proxy ${deviceHost} 3389 -L 13389`)}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200"
                  >
                    {copiedKey === 'rdp' ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                    复制
                  </button>
                </div>
                <div className="font-mono text-[11px] text-emerald-300 break-all">
                  remote-agent tcp-proxy {deviceHost} 3389 -L 13389
                </div>
                <div className="text-[10px] text-slate-500">
                  启动后用 Windows 自带 <code className="text-slate-300">mstsc /v:127.0.0.1:13389</code> 连接（丝滑原生 RDP，支持声音/多屏/剪贴板）
                </div>
              </div>
            )}

            <div className="rounded-lg border border-slate-800 bg-slate-950/80 p-2.5 space-y-1.5">
              <div className="flex items-center justify-between text-[11px] text-violet-300 font-medium">
                <span>macOS 屏幕共享 / VNC (5900)</span>
                <button
                  onClick={() => copyCmd('vnc', `remote-agent tcp-proxy ${deviceHost} 5900 -L 15900`)}
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200"
                >
                  {copiedKey === 'vnc' ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                  复制
                </button>
              </div>
              <div className="font-mono text-[11px] text-emerald-300 break-all">
                remote-agent tcp-proxy {deviceHost} 5900 -L 15900
              </div>
              <div className="text-[10px] text-slate-500">
                启动后用 macOS 屏幕共享 / RealVNC 连接 <code className="text-slate-300">vnc://127.0.0.1:15900</code>（也可在设备列表直接点「原生VNC」免客户端网页直连）
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Popover: Hotkeys */}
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

      {/* Popover: Clipboard */}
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

      {/* Popover: Fine-grained Quality, FPS, Scale & Multi-Monitor */}
      {showSettings && (
        <div className="absolute right-3 top-12 z-50 w-80 max-w-[94vw] rounded-xl border border-slate-700 bg-[#111929] p-4 shadow-2xl space-y-3.5 text-xs">
          <div className="flex items-center justify-between font-medium text-slate-100">
            <div className="flex items-center gap-1.5">
              <span>画质、帧率与多屏控制</span>
              <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/30 text-[10px] text-emerald-300">
                自动保存至{activeNetKind === 'lan' ? '内网' : '外网'}配置
              </span>
            </div>
            <button onClick={() => setShowSettings(false)}>
              <X className="w-3.5 h-3.5 text-slate-400" />
            </button>
          </div>

          <label className="flex items-center justify-between rounded-lg bg-slate-900/80 border border-slate-800 px-2.5 py-1.5 text-[11px] text-slate-300 cursor-pointer">
            <span>隐藏顶栏时在右上角显示实时流量/帧率浮窗</span>
            <input
              type="checkbox"
              checked={showStatsOverlay}
              onChange={(e) => setShowStatsOverlay(e.target.checked)}
            />
          </label>

          {screens.length > 0 && (
            <div>
              <label className="block text-slate-400 mb-1.5">显示器（支持新窗口并行打开多屏）</label>
              <div className="space-y-1.5">
                {screens.map((sc) => (
                  <div key={sc.index} className="flex items-center gap-1.5">
                    <button
                      onClick={() => applyVideoPreset({ display: sc.index })}
                      className={`flex-1 text-left px-2.5 py-1.5 rounded-lg border transition ${
                        videoPreset.display === sc.index
                          ? 'bg-sky-600 border-sky-500 text-white'
                          : 'bg-slate-800 border-slate-700 text-slate-300 hover:bg-slate-700'
                      }`}
                    >
                      屏 {sc.index + 1} · {sc.width}×{sc.height}
                    </button>
                    <button
                      onClick={() => openDisplayInNewWindow(sc.index)}
                      className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg border border-slate-700 bg-slate-800 hover:bg-slate-700 text-sky-300"
                      title="在独立新窗口中打开此屏幕"
                    >
                      <ExternalLink className="w-3 h-3" />
                      新窗
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div>
            <label className="block text-slate-400 mb-1.5">一键网络档位（自动按内/外网记忆）</label>
            <div className="grid grid-cols-3 gap-1.5">
              {[
                { label: '弱网省流', fps: 15, quality: 45, scale: 0.5 },
                { label: '外网均衡', fps: 30, quality: 70, scale: 0.75 },
                { label: '⚡内网60帧', fps: 60, quality: 85, scale: 0.85 },
                { label: '⚡原画60帧', fps: 60, quality: 95, scale: 1.0 },
                { label: '⚡高刷90帧', fps: 90, quality: 90, scale: 0.85 },
                { label: '⚡极速120帧', fps: 120, quality: 100, scale: 1.0 },
              ].map((p) => (
                <button
                  key={p.label}
                  onClick={() => applyVideoPreset({ fps: p.fps, quality: p.quality, scale: p.scale })}
                  className={`py-1.5 px-1.5 rounded-lg border text-[11px] transition ${
                    videoPreset.fps === p.fps && videoPreset.quality === p.quality
                      ? 'bg-sky-600 border-sky-500 text-white'
                      : 'bg-slate-800 border-slate-700 text-slate-300 hover:bg-slate-700'
                  }`}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="block text-slate-400 mb-1">帧率上限（当前 {videoPreset.fps} FPS，最高 120 FPS）</label>
            <div className="grid grid-cols-6 gap-1">
              {[15, 30, 45, 60, 90, 120].map((fps) => (
                <button
                  key={fps}
                  onClick={() => applyVideoPreset({ fps })}
                  className={`py-1 rounded border font-mono text-[11px] ${
                    videoPreset.fps === fps
                      ? 'bg-sky-600 border-sky-500 text-white'
                      : 'bg-slate-800 border-slate-700 text-slate-300'
                  }`}
                >
                  {fps}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="block text-slate-400 mb-1">压缩画质 / 码率档（当前 {videoPreset.quality}%）</label>
            <div className="grid grid-cols-6 gap-1">
              {[40, 60, 75, 85, 95, 100].map((q) => (
                <button
                  key={q}
                  onClick={() => applyVideoPreset({ quality: q })}
                  className={`py-1 rounded border font-mono text-[11px] ${
                    videoPreset.quality === q
                      ? 'bg-sky-600 border-sky-500 text-white'
                      : 'bg-slate-800 border-slate-700 text-slate-300'
                  }`}
                >
                  {q}%
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="block text-slate-400 mb-1">分辨率缩放（当前 {Math.round(videoPreset.scale * 100)}%）</label>
            <div className="grid grid-cols-5 gap-1">
              {[0.35, 0.5, 0.65, 0.85, 1.0].map((sc) => (
                <button
                  key={sc}
                  onClick={() => applyVideoPreset({ scale: sc })}
                  className={`py-1 rounded border font-mono text-[11px] ${
                    Math.abs(videoPreset.scale - sc) < 0.02
                      ? 'bg-sky-600 border-sky-500 text-white'
                      : 'bg-slate-800 border-slate-700 text-slate-300'
                  }`}
                >
                  {Math.round(sc * 100)}%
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

      {/* Main workspace */}
      <div className="flex-1 min-h-0 min-w-0 flex flex-col md:flex-row relative overflow-hidden">
        {errorMsg && (
          <div className="absolute top-3 left-1/2 -translate-x-1/2 z-30 rounded-xl border border-rose-500/50 bg-rose-950/90 px-4 py-2 text-xs text-rose-200 shadow-lg">
            {errorMsg}
          </div>
        )}

        {/* Subtle live throughput / FPS / RTT corner pill when HUD is hidden (great for testing presets) */}
        {activeView !== 'terminal' && isConnected && !effectiveHudShown && showStatsOverlay && (
          <div
            onClick={() => setHudVisible(true)}
            title="点击展开顶部控制栏调整画质/帧率"
            className="pointer-events-auto fixed top-2 right-2 z-30 cursor-pointer rounded-lg border border-slate-700/60 bg-slate-950/65 hover:bg-slate-900/90 backdrop-blur px-2.5 py-1 font-mono text-[10px] text-slate-200 flex items-center gap-1.5 transition"
          >
            <span className={activeNetKind === 'lan' ? 'text-emerald-400' : 'text-sky-400'}>
              {activeNetKind === 'lan' ? 'LAN' : 'WAN'}
            </span>
            <span>{stats.fps}fps</span>
            <span className="text-amber-300">
              {stats.bitrateMbps >= 1 ? `${stats.bitrateMbps.toFixed(1)}Mbps` : `${stats.throughputKBps}KB/s`}
            </span>
            <span className="text-slate-400">{(stats.throughputKBps / 1024).toFixed(2)}MB/s</span>
            <span className="text-emerald-300">{stats.rttMs ? `${stats.rttMs}ms` : ''}</span>
            <span className="text-slate-500">{stats.engine}</span>
          </div>
        )}

        {/* Released control floating banner */}
        {activeView !== 'terminal' && isConnected && !controlCaptured && (
          <div
            onClick={() => toggleCaptureControl(true)}
            className="absolute top-3 left-1/2 -translate-x-1/2 z-30 cursor-pointer inline-flex items-center gap-2 rounded-full border border-amber-400/50 bg-amber-950/90 px-4 py-1.5 text-xs text-amber-200 shadow-xl backdrop-blur hover:bg-amber-900/90 transition"
          >
            <Unlock className="w-3.5 h-3.5" />
            <span>已脱离键鼠控制（仅观看模式）— 点击画面或按 Ctrl+Alt+Q 恢复控制</span>
          </div>
        )}

        {activeView !== 'terminal' && (
          <div
            ref={desktopPaneRef}
            tabIndex={0}
            onMouseMove={handleMouseMove}
            onMouseDown={handleMouseDown}
            onMouseUp={handleMouseUp}
            onWheel={handleWheel}
            onContextMenu={(e) => e.preventDefault()}
            onKeyDown={handleKeyDown}
            onKeyUp={handleKeyUp}
            onTouchStart={handleTouchStart}
            onTouchMove={handleTouchMove}
            onTouchEnd={handleTouchEnd}
            className={`${
              activeView === 'split'
                ? 'flex-1 md:w-3/5 min-w-0 min-h-0 border-b md:border-b-0 md:border-r border-slate-800'
                : 'flex-1 min-w-0 min-h-0'
            } relative flex ${
              displayFit === 'actual' ? 'items-start justify-start overflow-auto' : 'items-center justify-center overflow-hidden'
            } bg-black outline-none touch-none cursor-default`}
          >
            {!isConnected && (
              <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/70 z-20 gap-3">
                <div className="w-8 h-8 rounded-full border-2 border-sky-500 border-t-transparent animate-spin" />
                <div className="text-sm text-slate-200">{statusText}</div>
              </div>
            )}

            <div style={frameBoxStyle} className="relative">
              <video
                ref={videoRef}
                autoPlay
                playsInline
                muted
                onLoadedMetadata={(e) => {
                  const v = e.currentTarget;
                  if (v.videoWidth && v.videoHeight) {
                    setFrameSize({ w: v.videoWidth, h: v.videoHeight });
                  }
                }}
                onResize={(e) => {
                  const v = e.currentTarget;
                  if (v.videoWidth && v.videoHeight) {
                    setFrameSize({ w: v.videoWidth, h: v.videoHeight });
                  }
                }}
                className={`w-full h-full ${displayFit === 'fill' ? 'object-fill' : 'object-contain'} ${usingH264 ? 'block' : 'hidden'}`}
              />
              <canvas
                ref={canvasRef}
                className={`w-full h-full ${usingH264 ? 'hidden' : 'block'}`}
              />
              {/* Virtual pointer overlay in Mobile Touchpad Mode */}
              {showMobileBar && touchMode === 'touchpad' && isConnected && (
                <div
                  style={{
                    left: `${virtualCursor.x * 100}%`,
                    top: `${virtualCursor.y * 100}%`,
                  }}
                  className="pointer-events-none absolute -translate-x-1 -translate-y-1 z-20"
                >
                  <svg width="22" height="22" viewBox="0 0 24 24" className="drop-shadow-[0_1px_3px_rgba(0,0,0,0.9)]">
                    <path
                      d="M4 2 L4 20 L9 15 L13 22 L16 20.5 L12 13.5 L19 13.5 Z"
                      fill="#38bdf8"
                      stroke="#ffffff"
                      strokeWidth="1.8"
                    />
                  </svg>
                </div>
              )}
            </div>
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
            {rtcClient ? (
              <Suspense
                fallback={
                  <div className="w-full h-full flex items-center justify-center bg-[#080c14] text-slate-400 text-xs gap-2">
                    <div className="w-4 h-4 rounded-full border-2 border-sky-500 border-t-transparent animate-spin" />
                    <span>正在加载终端...</span>
                  </div>
                }
              >
                <RemoteTerminal
                  client={rtcClient}
                  connected={isConnected}
                  deviceId={ticket.device.id}
                  defaultSSHMode={ticket.mode === 'ssh'}
                  defaultSSHPort={ticket.device.ssh_port || 22}
                  onRegisterWriter={(writer) => {
                    termWriterRef.current = writer;
                  }}
                />
              </Suspense>
            ) : (
              <div className="w-full h-full flex items-center justify-center bg-[#080c14] text-slate-400 text-xs gap-2">
                <div className="w-4 h-4 rounded-full border-2 border-sky-500 border-t-transparent animate-spin" />
                <span>正在初始化连接...</span>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Mobile Touch Control Bar (Touchpad/Direct switch + Left/Right/DoubleClick + Keyboard + Shortcuts) */}
      {activeView !== 'terminal' && showMobileBar && (
        <div className="border-t border-slate-800 bg-[#0d1424] px-2.5 py-2 space-y-2 shrink-0">
          {showMobileKb && (
            <form onSubmit={sendMobileText} className="flex items-center gap-2">
              <input
                autoFocus
                value={mobileKbText}
                onChange={(e) => setMobileKbText(e.target.value)}
                placeholder="输入英文或中文，点发送直接输入到远端..."
                className="flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white focus:border-sky-500 focus:outline-none"
              />
              <button
                type="submit"
                className="px-3 py-1.5 rounded-lg bg-sky-600 text-white text-xs font-medium shrink-0"
              >
                发送
              </button>
              <button
                type="button"
                onClick={() => setShowMobileKb(false)}
                className="p-1.5 rounded-lg bg-slate-800 text-slate-300"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </form>
          )}
          <div className="flex items-center gap-1.5 overflow-x-auto text-[11px]">
            <button
              onClick={() => setTouchMode((m) => (m === 'touchpad' ? 'direct' : 'touchpad'))}
              className={`px-2.5 py-1.5 rounded-lg font-medium shrink-0 border ${
                touchMode === 'touchpad'
                  ? 'bg-sky-600 border-sky-500 text-white'
                  : 'bg-emerald-600 border-emerald-500 text-white'
              }`}
            >
              {touchMode === 'touchpad' ? '🖱️ 触控板' : '👆 直点'}
            </button>
            <button
              onClick={() => {
                const cur = virtualCursorRef.current;
                clientRef.current?.sendMouseButton('left', true, cur.x, cur.y);
                clientRef.current?.sendMouseButton('left', false, cur.x, cur.y);
              }}
              className="px-2.5 py-1.5 rounded-lg bg-slate-800 text-slate-100 border border-slate-700 shrink-0"
            >
              左键
            </button>
            <button
              onClick={() => {
                const cur = virtualCursorRef.current;
                clientRef.current?.sendMouseButton('right', true, cur.x, cur.y);
                clientRef.current?.sendMouseButton('right', false, cur.x, cur.y);
              }}
              className="px-2.5 py-1.5 rounded-lg bg-slate-800 text-slate-100 border border-slate-700 shrink-0"
            >
              右键
            </button>
            <button
              onClick={() => {
                const cur = virtualCursorRef.current;
                clientRef.current?.sendMouseButton('left', true, cur.x, cur.y);
                clientRef.current?.sendMouseButton('left', false, cur.x, cur.y);
                setTimeout(() => {
                  clientRef.current?.sendMouseButton('left', true, cur.x, cur.y);
                  clientRef.current?.sendMouseButton('left', false, cur.x, cur.y);
                }, 60);
              }}
              className="px-2.5 py-1.5 rounded-lg bg-slate-800 text-slate-100 border border-slate-700 shrink-0"
            >
              双击
            </button>
            <button
              onClick={() => setShowMobileKb((v) => !v)}
              className="px-2.5 py-1.5 rounded-lg bg-violet-600/90 text-white shrink-0"
            >
              ⌨️ 键盘
            </button>
            {[
              { label: 'Esc', keys: ['esc'] },
              { label: 'Tab', keys: ['tab'] },
              { label: 'Win', keys: ['win'] },
              { label: '复制', keys: ['ctrl', 'c'] },
              { label: '粘贴', keys: ['ctrl', 'v'] },
              { label: '⌫', keys: ['backspace'] },
              { label: '↵', keys: ['enter'] },
            ].map((b) => (
              <button
                key={b.label}
                onClick={() => clientRef.current?.sendHotkey(b.keys)}
                className="px-2 py-1.5 rounded-lg bg-slate-800 text-slate-200 border border-slate-700/80 shrink-0"
              >
                {b.label}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
