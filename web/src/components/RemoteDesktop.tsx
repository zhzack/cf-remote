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
  Volume2,
  VolumeX,
  Mic,
  MousePointer2,
  Video,
  VideoOff,
  FolderOpen,
  Eye,
  EyeOff,
  Shield,
  Upload,
} from 'lucide-react';
import { ConnectTicketResponse, ScreenDesc } from '../types';
import {
  AudioMode,
  ConnectionRoute,
  FileTransferProgress,
  RemoteRTCClient,
  VideoQualityPreset,
  VideoStats,
} from '../lib/rtcClient';
import { FileManagerDrawer } from './FileManagerDrawer';
import {
  ReleaseHotkey,
  PRESET_RELEASE_HOTKEYS,
  loadReleaseHotkey,
  saveReleaseHotkey,
  matchesReleaseHotkey,
  recordHotkeyFromEvent,
  lockBrowserKeyboard,
  unlockBrowserKeyboard,
} from '../lib/hotkeys';

const RemoteTerminal = React.lazy(() =>
  import('./RemoteTerminal').then((m) => ({ default: m.RemoteTerminal }))
);

interface Props {
  ticket: ConnectTicketResponse;
  initialDisplay?: number;
  initialInputOnly?: boolean;
  readOnly?: boolean;
  guestBanner?: { label?: string; expiresAt: number };
  onExit: () => void;
}

const AUDIO_MODE_LABELS: Record<AudioMode, string> = {
  off: '静音',
  system: '系统声音',
  mic: '远端麦克风',
  both: '系统+麦',
};

const VALID_CSS_CURSORS = new Set([
  'default',
  'auto',
  'none',
  'pointer',
  'text',
  'vertical-text',
  'move',
  'wait',
  'progress',
  'crosshair',
  'not-allowed',
  'no-drop',
  'ns-resize',
  'ew-resize',
  'nesw-resize',
  'nwse-resize',
  'n-resize',
  's-resize',
  'e-resize',
  'w-resize',
  'ne-resize',
  'nw-resize',
  'se-resize',
  'sw-resize',
  'col-resize',
  'row-resize',
  'all-scroll',
  'grab',
  'grabbing',
  'help',
  'copy',
  'alias',
  'cell',
  'context-menu',
  'zoom-in',
  'zoom-out',
]);

function normalizeCursorShape(shape: string): string {
  const s = (shape || 'default').trim().toLowerCase();
  return VALID_CSS_CURSORS.has(s) ? s : 'default';
}

interface DesktopUploadItem extends FileTransferProgress {
  status: 'active' | 'done' | 'error';
  error?: string;
}

export const RemoteDesktop: React.FC<Props> = ({
  ticket,
  initialDisplay = 0,
  initialInputOnly = false,
  readOnly = false,
  guestBanner,
  onExit,
}) => {
  const readOnlyRef = useRef<boolean>(Boolean(readOnly));
  readOnlyRef.current = Boolean(readOnly);
  const [guestNow, setGuestNow] = useState<number>(() => Date.now());
  useEffect(() => {
    if (!guestBanner) return;
    const t = window.setInterval(() => setGuestNow(Date.now()), 30000);
    return () => window.clearInterval(t);
  }, [guestBanner]);
  const guestRemainingMinutes = guestBanner
    ? Math.max(0, Math.ceil((guestBanner.expiresAt - guestNow) / 60000))
    : 0;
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
    !readOnly && (ticket.mode === 'terminal' || ticket.mode === 'ssh') ? 'terminal' : 'desktop'
  );
  const activeViewRef = useRef<'desktop' | 'terminal' | 'split'>(activeView);
  activeViewRef.current = activeView;

  // Configurable release-control hotkey (shared across Desktop/KVM/RDP/VNC) + Keyboard Lock state
  const [releaseHotkey, setReleaseHotkey] = useState<ReleaseHotkey>(() => loadReleaseHotkey());
  const releaseHotkeyRef = useRef<ReleaseHotkey>(releaseHotkey);
  releaseHotkeyRef.current = releaseHotkey;
  const [recordingHotkey, setRecordingHotkey] = useState<boolean>(false);
  const recordingHotkeyRef = useRef<boolean>(false);
  recordingHotkeyRef.current = recordingHotkey;
  const [keyboardLocked, setKeyboardLocked] = useState<boolean>(false);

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
          codec: cfg.codec || 'auto',
          idle_save: cfg.idle_save,
          text_sharp: cfg.text_sharp,
          displayFit: fit,
        })
      );
    } catch {}
  };

  // Input-Only KVM Mode (zero video traffic, pure mouse & keyboard control)
  const [inputOnly, setInputOnly] = useState<boolean>(!readOnly && Boolean(initialInputOnly));
  const inputOnlyRef = useRef<boolean>(inputOnly);
  inputOnlyRef.current = inputOnly;
  const [kvmSensitivity, setKvmSensitivity] = useState<number>(() => {
    try {
      const saved = parseFloat(localStorage.getItem('cf_remote_kvm_sens') || '1.2');
      if (Number.isFinite(saved) && saved >= 0.5 && saved <= 2.5) return saved;
    } catch {}
    return 1.2;
  });
  const kvmSensitivityRef = useRef<number>(kvmSensitivity);
  kvmSensitivityRef.current = kvmSensitivity;
  const [pointerLocked, setPointerLocked] = useState<boolean>(false);
  const pointerLockedRef = useRef<boolean>(false);
  pointerLockedRef.current = pointerLocked;
  const [kvmKeyCount, setKvmKeyCount] = useState<number>(0);
  const [kvmMouseCount, setKvmMouseCount] = useState<number>(0);
  const [kvmLastKey, setKvmLastKey] = useState<string>('');
  const kvmPadRef = useRef<HTMLDivElement | null>(null);
  const kvmDragRef = useRef<{ active: boolean; lastX: number; lastY: number; moved: number }>({
    active: false,
    lastX: 0,
    lastY: 0,
    moved: 0,
  });

  // Live Audio Streaming state (off | system | mic | both)
  const [audioMode, setAudioMode] = useState<AudioMode>('off');
  const audioModeRef = useRef<AudioMode>('off');
  audioModeRef.current = audioMode;
  const [audioVolume, setAudioVolume] = useState<number>(0.85);
  const audioVolumeRef = useRef<number>(0.85);
  audioVolumeRef.current = audioVolume;
  const [audioStatusMsg, setAudioStatusMsg] = useState<string>('');
  const [audioActive, setAudioActive] = useState<boolean>(false);
  const [audioError, setAudioError] = useState<boolean>(false);
  const [showAudioMenu, setShowAudioMenu] = useState<boolean>(false);
  const audioElRef = useRef<HTMLAudioElement | null>(null);
  const audioStreamRef = useRef<MediaStream | null>(null);

  const [videoPreset, setVideoPreset] = useState<VideoQualityPreset>({
    mode: 'auto',
    fps: 30,
    quality: 75,
    scale: 0.75,
    display: initialDisplay,
    enabled: ticket.mode === 'full' && !initialInputOnly,
    paused: Boolean(initialInputOnly),
    codec: 'auto',
    idle_save: true,
    text_sharp: false,
  });

  // Pro Features state: File Manager, Desktop Drag-Drop Uploads, Remote Cursor, Privacy Mode, Windows Display Mode
  const [showFileManager, setShowFileManager] = useState<boolean>(false);
  const showFileManagerRef = useRef<boolean>(false);
  showFileManagerRef.current = showFileManager;
  const [filesReady, setFilesReady] = useState<boolean>(false);
  const [desktopDragOver, setDesktopDragOver] = useState<boolean>(false);
  const desktopDragDepthRef = useRef<number>(0);
  const [desktopUploads, setDesktopUploads] = useState<DesktopUploadItem[]>([]);
  const [remoteCursor, setRemoteCursor] = useState<string>('default');

  const [privacyEnabled, setPrivacyEnabled] = useState<boolean>(false);
  const privacyEnabledRef = useRef<boolean>(false);
  privacyEnabledRef.current = privacyEnabled;
  const [privacyStatusMsg, setPrivacyStatusMsg] = useState<string>('');
  const [privacyError, setPrivacyError] = useState<boolean>(false);

  const [displayModeStatus, setDisplayModeStatus] = useState<{ text: string; isError: boolean } | null>(null);
  const [physicalDisplayInfo, setPhysicalDisplayInfo] = useState<{
    width: number;
    height: number;
    nativeWidth: number;
    nativeHeight: number;
  } | null>(null);
  const prePhysicalScaleRef = useRef<number | null>(null);
  const videoPresetRef = useRef<VideoQualityPreset>(videoPreset);
  videoPresetRef.current = videoPreset;
  const activeNetKindRef = useRef<'lan' | 'wan' | null>(null);
  const [activeNetKind, setActiveNetKind] = useState<'lan' | 'wan'>('wan');
  const [showStatsOverlay, setShowStatsOverlay] = useState<boolean>(true);
  const [autoAbr, setAutoAbr] = useState<boolean>(() => {
    try {
      const v = localStorage.getItem('cf_remote_auto_abr');
      return v === null ? true : v === '1';
    } catch {
      return true;
    }
  });
  const autoAbrRef = useRef<boolean>(autoAbr);
  autoAbrRef.current = autoAbr;
  const [abrNotice, setAbrNotice] = useState<string>('');
  const abrNoticeTimerRef = useRef<number | null>(null);
  const abrCeilingRef = useRef<{ scale: number; fps: number; quality: number } | null>(null);
  const statsRef = useRef<VideoStats>(stats);
  statsRef.current = stats;

  // Input control capture / release state (hotkey: Ctrl + Alt + Q)
  const [controlCaptured, setControlCaptured] = useState<boolean>(!readOnly && ticket.mode === 'full');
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

  // Auto-hide top HUD in desktop mode (default hidden; reveal via Ctrl+Alt+H or top pill; shown in KVM mode)
  const [hudVisible, setHudVisible] = useState<boolean>(ticket.mode !== 'full' || Boolean(initialInputOnly));
  const [hudPinned, setHudPinned] = useState<boolean>(ticket.mode !== 'full' || Boolean(initialInputOnly));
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
    if (readOnlyRef.current) {
      setControlCaptured(false);
      return;
    }
    const next = force !== undefined ? force : !controlCapturedRef.current;
    setControlCaptured(next);
    if (!next) {
      releaseRemoteModifiers();
      unlockBrowserKeyboard();
      setKeyboardLocked(false);
      desktopPaneRef.current?.blur();
      kvmPadRef.current?.blur();
      if (document.pointerLockElement) {
        try {
          document.exitPointerLock();
        } catch {}
      }
      if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
        setIsFullscreen(false);
      }
    } else {
      setTimeout(() => {
        if (inputOnlyRef.current) kvmPadRef.current?.focus();
        else desktopPaneRef.current?.focus();
      }, 20);
    }
  };

  const applyReleaseHotkey = (hk: ReleaseHotkey) => {
    setReleaseHotkey(hk);
    releaseHotkeyRef.current = hk;
    saveReleaseHotkey(hk);
    setRecordingHotkey(false);
  };

  // Global capture-phase keyboard listener:
  // 1) Supports custom configurable release hotkey (default Ctrl+Alt+Q)
  // 2) Ctrl+Alt+H toggles HUD
  // 3) Forwards ALL keys (including Esc, Tab, Backspace, Win, F1-F12) directly to remote in Desktop & KVM modes
  //    even if focus moved to HUD/sliders, so KVM never drops keyboard input!
  useEffect(() => {
    const isTypingField = (target: EventTarget | null): boolean => {
      const el = target as HTMLElement | null;
      if (!el) return false;
      const tag = (el.tagName || '').toLowerCase();
      return tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable;
    };

    const onGlobalKeyDown = (e: KeyboardEvent) => {
      if (recordingHotkeyRef.current) {
        e.preventDefault();
        e.stopPropagation();
        if (e.code === 'Escape') {
          setRecordingHotkey(false);
          return;
        }
        const recorded = recordHotkeyFromEvent(e);
        if (recorded) {
          applyReleaseHotkey(recorded);
        }
        return;
      }

      if (matchesReleaseHotkey(e, releaseHotkeyRef.current)) {
        e.preventDefault();
        e.stopPropagation();
        suppressedKeyCodesRef.current.add(e.code);
        toggleCaptureControl();
        return;
      }

      if (e.ctrlKey && e.altKey && (e.code === 'KeyH' || e.key.toLowerCase() === 'h')) {
        e.preventDefault();
        e.stopPropagation();
        suppressedKeyCodesRef.current.add(e.code || 'KeyH');
        setHudVisible((v) => !v);
        return;
      }

      if (showFileManagerRef.current) {
        if (e.code === 'Escape' && !isTypingField(e.target) && !isTypingField(document.activeElement)) {
          e.preventDefault();
          setShowFileManager(false);
        }
        return;
      }

      if (readOnlyRef.current || !controlCapturedRef.current || activeViewRef.current === 'terminal') return;
      if (isTypingField(e.target) || isTypingField(document.activeElement)) return;

      e.preventDefault();
      e.stopPropagation();
      clientRef.current?.sendKey(e.code, e.key, true);
      if (inputOnlyRef.current) {
        setKvmKeyCount((c) => c + 1);
        setKvmLastKey(e.key === ' ' ? 'Space' : e.key || e.code);
      }
    };

    const onGlobalKeyUp = (e: KeyboardEvent) => {
      if (recordingHotkeyRef.current) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (suppressedKeyCodesRef.current.delete(e.code)) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (showFileManagerRef.current) return;
      if (readOnlyRef.current || !controlCapturedRef.current || activeViewRef.current === 'terminal') return;
      if (isTypingField(e.target) || isTypingField(document.activeElement)) return;

      e.preventDefault();
      e.stopPropagation();
      clientRef.current?.sendKey(e.code, e.key, false);
    };

    window.addEventListener('keydown', onGlobalKeyDown, true);
    window.addEventListener('keyup', onGlobalKeyUp, true);
    return () => {
      window.removeEventListener('keydown', onGlobalKeyDown, true);
      window.removeEventListener('keyup', onGlobalKeyUp, true);
    };
  }, []);

  // Keep fullscreen, Keyboard Lock & pointer lock state synced and clear pending timers on unmount
  useEffect(() => {
    const onFsChange = () => {
      const fs = Boolean(document.fullscreenElement);
      setIsFullscreen(fs);
      if (fs) {
        lockBrowserKeyboard().then((ok) => setKeyboardLocked(ok));
      } else {
        unlockBrowserKeyboard();
        setKeyboardLocked(false);
      }
    };
    const onPlChange = () => {
      const locked = Boolean(kvmPadRef.current && document.pointerLockElement === kvmPadRef.current);
      setPointerLocked(locked);
      if (locked) {
        kvmPadRef.current?.focus();
      }
    };
    document.addEventListener('fullscreenchange', onFsChange);
    document.addEventListener('pointerlockchange', onPlChange);
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange);
      document.removeEventListener('pointerlockchange', onPlChange);
      unlockBrowserKeyboard();
      if (document.pointerLockElement) {
        try {
          document.exitPointerLock();
        } catch {}
      }
      if (touchStateRef.current.longPressTimer) {
        window.clearTimeout(touchStateRef.current.longPressTimer);
        touchStateRef.current.longPressTimer = null;
      }
    };
  }, []);

  // Sync audio element volume & mute state
  useEffect(() => {
    const el = audioElRef.current;
    if (!el) return;
    el.volume = Math.max(0, Math.min(1, audioVolume));
    el.muted = audioMode === 'off';
  }, [audioVolume, audioMode]);

  // Persist Auto-ABR preference
  useEffect(() => {
    try {
      localStorage.setItem('cf_remote_auto_abr', autoAbr ? '1' : '0');
    } catch {}
  }, [autoAbr]);

  const showAbrBanner = (msg: string) => {
    setAbrNotice(msg);
    if (abrNoticeTimerRef.current !== null) window.clearTimeout(abrNoticeTimerRef.current);
    abrNoticeTimerRef.current = window.setTimeout(() => {
      setAbrNotice('');
      abrNoticeTimerRef.current = null;
    }, 3500);
  };

  // Clear ABR toast timer only on component unmount (never inside ABR interval re-runs,
  // otherwise a video resize cancels the hide timer and leaves the toast stuck forever!)
  useEffect(() => {
    return () => {
      if (abrNoticeTimerRef.current !== null) {
        window.clearTimeout(abrNoticeTimerRef.current);
        abrNoticeTimerRef.current = null;
      }
    };
  }, []);

  const frameSizeRef = useRef<{ w: number; h: number }>(frameSize);
  frameSizeRef.current = frameSize;
  const screensRef = useRef<ScreenDesc[]>(screens);
  screensRef.current = screens;

  // Real-time Weak-Network Auto-ABR: steps down 4K/1440p -> 1080p -> 720p -> 540p when WAN stalls,
  // and recovers smoothly when RTT & FPS stabilize (never overwriting user's saved ceiling!).
  useEffect(() => {
    if (!autoAbr || inputOnly || activeView === 'terminal') return;
    if (route !== 'turn' && route !== 'p2p') return;
    let badTicks = 0;
    let goodTicks = 0;

    const timer = window.setInterval(() => {
      if (!autoAbrRef.current || inputOnlyRef.current || activeViewRef.current === 'terminal') return;
      const st = statsRef.current;
      const cur = videoPresetRef.current;
      const sc = screensRef.current[cur.display] || screensRef.current[0];
      const nativeH = sc?.height || frameSizeRef.current.h || 1080;
      if (!nativeH || st.engine === 'none' || st.engine === 'paused') return;

      const ceiling = abrCeilingRef.current || { scale: cur.scale, fps: cur.fps, quality: cur.quality };
      abrCeilingRef.current = ceiling;

      const curOutH = Math.round(nativeH * cur.scale);
      // Do not falsely treat static idle screens (low bitrate under QVBR/JPEG) as network congestion
      const underLoad = st.rttMs > 90 || st.bitrateMbps >= 1.2;
      const congested =
        (st.rttMs > 125 && curOutH > 540) ||
        (underLoad && st.fps > 0 && cur.fps >= 20 && st.fps < cur.fps * 0.58);
      const healthy =
        st.rttMs > 0 && st.rttMs < 55 && st.fps >= Math.max(12, cur.fps * 0.85);

      if (congested) {
        badTicks++;
        goodTicks = 0;
        if (badTicks >= 2) {
          badTicks = 0;
          let nextH = 540;
          let nextFps = 15;
          let nextQ = 45;
          if (curOutH > 1180) {
            nextH = 1080;
            nextFps = Math.min(cur.fps, 30);
            nextQ = Math.min(cur.quality, 70);
          } else if (curOutH > 780) {
            nextH = 720;
            nextFps = Math.min(cur.fps, 24);
            nextQ = Math.min(cur.quality, 55);
          } else if (curOutH > 580) {
            nextH = 540;
            nextFps = 15;
            nextQ = 45;
          } else {
            return;
          }
          const nextScale = Math.min(1, Math.max(0.25, Number((nextH / nativeH).toFixed(3))));
          if (nextScale >= cur.scale - 0.01) return;
          const nextCfg: VideoQualityPreset = { ...cur, scale: nextScale, fps: nextFps, quality: nextQ };
          setVideoPreset(nextCfg);
          clientRef.current?.updateVideoConfig(nextCfg);
          showAbrBanner(`检测到弱网 (RTT ${st.rttMs || '--'}ms / ${st.fps}fps)，已自动降至 ${nextH}p · ${nextFps}fps`);
        }
      } else if (healthy) {
        goodTicks++;
        badTicks = 0;
        if (goodTicks >= 4 && cur.scale < ceiling.scale - 0.03) {
          goodTicks = 0;
          let nextH = Math.round(nativeH * ceiling.scale);
          let nextFps = ceiling.fps;
          let nextQ = ceiling.quality;
          if (curOutH < 680 && nextH >= 720) {
            nextH = 720;
            nextFps = Math.min(ceiling.fps, 24);
            nextQ = Math.min(ceiling.quality, 55);
          } else if (curOutH < 1020 && nextH >= 1080) {
            nextH = 1080;
            nextFps = Math.min(ceiling.fps, 30);
            nextQ = Math.min(ceiling.quality, 70);
          }
          const nextScale = Math.min(ceiling.scale, Math.max(0.25, Number((nextH / nativeH).toFixed(3))));
          if (nextScale <= cur.scale + 0.01) return;
          const nextCfg: VideoQualityPreset = { ...cur, scale: nextScale, fps: nextFps, quality: nextQ };
          setVideoPreset(nextCfg);
          clientRef.current?.updateVideoConfig(nextCfg);
          showAbrBanner(`网络已恢复稳定，画质自动回升至 ${nextH}p · ${nextFps}fps`);
        }
      } else {
        badTicks = Math.max(0, badTicks - 1);
      }
    }, 4000);

    return () => {
      window.clearInterval(timer);
    };
  }, [autoAbr, inputOnly, activeView, route]);

  // Persist KVM sensitivity
  useEffect(() => {
    try {
      localStorage.setItem('cf_remote_kvm_sens', String(kvmSensitivity));
    } catch {}
  }, [kvmSensitivity]);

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
            const paused = inputOnlyRef.current;
            const sc0 = screens[cur.display] || screens[0] || ticket.device.screens?.[cur.display] || ticket.device.screens?.[0];
            const nativeH = sc0?.height || 1080;
            // On WAN, automatically cap 4K/2K screens to 1080p (~0.50 on 4K) by default so remote viewing stays fluid!
            const defaultWanScale = nativeH > 1150 ? Math.max(0.35, Number((1080 / nativeH).toFixed(3))) : 0.75;
            const applied: VideoQualityPreset = saved
              ? {
                  ...cur,
                  mode: saved.mode || 'auto',
                  fps: saved.fps || (netKind === 'lan' ? 60 : 24),
                  quality: saved.quality || (netKind === 'lan' ? 85 : 65),
                  scale: saved.scale || (netKind === 'lan' ? 0.85 : defaultWanScale),
                  codec: saved.codec || cur.codec || 'auto',
                  idle_save: saved.idle_save !== undefined ? Boolean(saved.idle_save) : netKind === 'wan',
                  text_sharp: saved.text_sharp !== undefined ? Boolean(saved.text_sharp) : Boolean(cur.text_sharp),
                  display: cur.display,
                  enabled: !paused,
                  paused,
                }
              : netKind === 'lan'
              ? {
                  ...cur,
                  fps: 60,
                  quality: 85,
                  scale: 0.85,
                  codec: cur.codec || 'auto',
                  idle_save: false,
                  text_sharp: Boolean(cur.text_sharp),
                  display: cur.display,
                  enabled: !paused,
                  paused,
                }
              : {
                  ...cur,
                  fps: 24,
                  quality: 65,
                  scale: defaultWanScale,
                  codec: cur.codec || 'auto',
                  idle_save: true,
                  text_sharp: Boolean(cur.text_sharp),
                  display: cur.display,
                  enabled: !paused,
                  paused,
                };
            abrCeilingRef.current = { scale: applied.scale, fps: applied.fps, quality: applied.quality };
            if (saved?.displayFit) {
              setDisplayFit(saved.displayFit);
            }
            setVideoPreset(applied);
            client.updateVideoConfig(applied);
          }
        }
      },
      onControlOpen: () => {
        const paused = inputOnlyRef.current;
        const cur = {
          ...videoPresetRef.current,
          paused,
          enabled: ticket.mode === 'full' && !paused,
        };
        setVideoPreset(cur);
        client.updateVideoConfig(cur);
        if (audioModeRef.current !== 'off') {
          client.sendAudioConfig(audioModeRef.current);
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
      onAudioStream: (stream) => {
        audioStreamRef.current = stream;
        const el = audioElRef.current;
        if (el) {
          el.srcObject = stream;
          el.volume = audioVolumeRef.current;
          el.muted = audioModeRef.current === 'off';
          if (audioModeRef.current !== 'off') {
            el.play().catch(() => {});
          }
        }
      },
      onAudioStatus: (st) => {
        if (st.error) {
          setAudioError(true);
          setAudioActive(false);
          setAudioStatusMsg(st.error);
        } else {
          setAudioError(false);
          const isOn = st.active !== undefined ? Boolean(st.active) : st.mode !== 'off';
          setAudioActive(isOn);
          if (st.message) {
            setAudioStatusMsg(st.message);
          } else if (isOn) {
            const label =
              st.mode && st.mode in AUDIO_MODE_LABELS
                ? AUDIO_MODE_LABELS[st.mode as AudioMode]
                : AUDIO_MODE_LABELS[audioModeRef.current];
            setAudioStatusMsg(`正在播放：${label}`);
          } else {
            setAudioStatusMsg('');
          }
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
      onCursorShape: (shape) => setRemoteCursor(normalizeCursorShape(shape)),
      onPrivacyStatus: (enabled, mode, error) => {
        setPrivacyEnabled(Boolean(enabled));
        if (error) {
          setPrivacyError(true);
          setPrivacyStatusMsg(error);
        } else {
          setPrivacyError(false);
          if (enabled) {
            setPrivacyStatusMsg(mode ? `防窥已启用 (${mode})` : '远端屏幕防窥已启用');
          } else {
            setPrivacyStatusMsg('已关闭防窥模式');
          }
        }
      },
      onPhysicalDisplayInfo: (info) => {
        if (info.width > 0 && info.height > 0) {
          setPhysicalDisplayInfo({
            width: info.width,
            height: info.height,
            nativeWidth: info.nativeWidth || info.width,
            nativeHeight: info.nativeHeight || info.height,
          });
          if (
            info.nativeWidth > 0 &&
            info.nativeHeight > 0 &&
            (info.width !== info.nativeWidth || info.height !== info.nativeHeight)
          ) {
            setDisplayModeStatus({
              text: `当前临时物理分辨率 ${info.width}×${info.height}（原生 ${info.nativeWidth}×${info.nativeHeight}）`,
              isError: false,
            });
          }
        }
      },
      onDisplayModeStatus: (width, height, restored, error, meta) => {
        if (meta?.screens && meta.screens.length > 0) {
          setScreens(meta.screens);
        } else if (!error && width > 0 && height > 0) {
          setScreens((prev) => {
            if (prev.length === 0) return prev;
            const dIdx = videoPresetRef.current.display;
            return prev.map((s) => (s.index === dIdx ? { ...s, width, height } : s));
          });
        }
        if (!error && width > 0 && height > 0) {
          setPhysicalDisplayInfo((prev) => ({
            width,
            height,
            nativeWidth: meta?.nativeWidth || (restored ? width : prev?.nativeWidth || width),
            nativeHeight: meta?.nativeHeight || (restored ? height : prev?.nativeHeight || height),
          }));
        }

        if (error) {
          setDisplayModeStatus({ text: `切换失败: ${error}`, isError: true });
        } else if (restored) {
          const msg = width && height ? `已恢复原生分辨率 (${width}×${height})` : '已恢复原生分辨率';
          setDisplayModeStatus({ text: msg, isError: false });
          setAbrNotice(msg);
          if (abrNoticeTimerRef.current !== null) window.clearTimeout(abrNoticeTimerRef.current);
          abrNoticeTimerRef.current = window.setTimeout(() => setAbrNotice(''), 4000);
          // Restore prior software scale (e.g. 0.5 on 4K WAN) if we temporarily bumped scale to 1.0
          if (prePhysicalScaleRef.current !== null) {
            const prevScale = prePhysicalScaleRef.current;
            prePhysicalScaleRef.current = null;
            const nextCfg: VideoQualityPreset = { ...videoPresetRef.current, scale: prevScale };
            setVideoPreset(nextCfg);
            abrCeilingRef.current = { scale: nextCfg.scale, fps: nextCfg.fps, quality: nextCfg.quality };
            clientRef.current?.updateVideoConfig(nextCfg);
          }
        } else if (width && height) {
          const isNative =
            Boolean(meta?.nativeWidth && meta?.nativeHeight) &&
            width === meta?.nativeWidth &&
            height === meta?.nativeHeight;
          const msg = isNative
            ? `当前已是原生分辨率 (${width}×${height})`
            : `已临时切换物理分辨率为 ${width}×${height}（1:1 采集，断开自动恢复）`;
          setDisplayModeStatus({ text: msg, isError: false });
          setAbrNotice(msg);
          if (abrNoticeTimerRef.current !== null) window.clearTimeout(abrNoticeTimerRef.current);
          abrNoticeTimerRef.current = window.setTimeout(() => setAbrNotice(''), 4000);
          // Avoid double-downscaling (e.g. 1080p physical * 0.5 scale = 540p): bump capture scale to 1.0
          if (!isNative && videoPresetRef.current.scale < 0.99) {
            if (prePhysicalScaleRef.current === null) {
              prePhysicalScaleRef.current = videoPresetRef.current.scale;
            }
            const nextCfg: VideoQualityPreset = { ...videoPresetRef.current, scale: 1.0 };
            setVideoPreset(nextCfg);
            abrCeilingRef.current = { scale: nextCfg.scale, fps: nextCfg.fps, quality: nextCfg.quality };
            clientRef.current?.updateVideoConfig(nextCfg);
          }
        } else {
          setDisplayModeStatus({
            text: '当前已是原生分辨率，无需恢复',
            isError: false,
          });
        }
      },
      onFilesReady: (ready) => setFilesReady(ready),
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
    const merged: VideoQualityPreset = {
      ...videoPresetRef.current,
      ...next,
    };
    if (next.paused !== undefined) {
      merged.enabled = !next.paused;
    }
    setVideoPreset(merged);
    abrCeilingRef.current = { scale: merged.scale, fps: merged.fps, quality: merged.quality };
    clientRef.current?.updateVideoConfig(merged);
    if (activeNetKindRef.current) {
      saveProfile(activeNetKindRef.current, merged, displayFitRef.current);
    }
  };

  const selectAudioMode = (mode: AudioMode) => {
    setAudioMode(mode);
    audioModeRef.current = mode;
    setAudioError(false);
    setAudioActive(mode !== 'off');
    setAudioStatusMsg(mode === 'off' ? '' : `正在请求远端「${AUDIO_MODE_LABELS[mode]}」音频流...`);
    clientRef.current?.sendAudioConfig(mode);
    // Unlock HTML5 audio playback directly inside user click gesture
    const el = audioElRef.current;
    if (el) {
      if (audioStreamRef.current && el.srcObject !== audioStreamRef.current) {
        el.srcObject = audioStreamRef.current;
      }
      el.volume = audioVolumeRef.current;
      el.muted = mode === 'off';
      if (mode !== 'off') {
        el.play().catch(() => {});
      }
    }
  };

  const toggleInputOnly = (force?: boolean) => {
    const next = force !== undefined ? force : !inputOnlyRef.current;
    setInputOnly(next);
    inputOnlyRef.current = next;
    if (!next && document.pointerLockElement) {
      try {
        document.exitPointerLock();
      } catch {}
    }
    if (next && activeView === 'terminal') {
      setActiveView('desktop');
    }
    if (next) {
      setHudVisible(true);
      setTimeout(() => kvmPadRef.current?.focus(), 40);
    } else {
      setTimeout(() => desktopPaneRef.current?.focus(), 40);
    }
    applyVideoPreset({ paused: next, enabled: !next });
  };

  const applyDisplayFit = (nextFit: 'fit' | 'fill' | 'actual') => {
    setDisplayFit(nextFit);
    if (activeNetKindRef.current) {
      saveProfile(activeNetKindRef.current, videoPresetRef.current, nextFit);
    }
  };

  const togglePrivacyMode = (force?: boolean) => {
    const next = force !== undefined ? force : !privacyEnabledRef.current;
    setPrivacyError(false);
    setPrivacyStatusMsg(next ? '正在开启远端黑屏防窥...' : '正在关闭防窥模式...');
    clientRef.current?.sendPrivacyMode(next);
  };

  const requestDisplayMode = (opts: { display?: number; width?: number; height?: number; restore?: boolean }) => {
    setDisplayModeStatus({
      text: opts.restore ? '正在恢复远端原生分辨率...' : `正在切换远端分辨率为 ${opts.width}×${opts.height}...`,
      isError: false,
    });
    clientRef.current?.sendDisplayMode(opts);
  };

  const upsertDesktopUpload = (item: DesktopUploadItem) => {
    setDesktopUploads((prev) => {
      const idx = prev.findIndex((u) => u.reqId === item.reqId);
      if (idx === -1) return [item, ...prev].slice(0, 6);
      const next = [...prev];
      next[idx] = item;
      return next;
    });
  };

  const removeDesktopUpload = (reqId: string) => {
    setDesktopUploads((prev) => prev.filter((u) => u.reqId !== reqId));
  };

  const uploadDroppedToDesktop = async (files: FileList) => {
    const client = clientRef.current;
    if (!client || !client.isFilesReady()) {
      setErrorMsg('P2P 文件通道尚未就绪，无法上传到远端桌面');
      window.setTimeout(() => setErrorMsg(''), 3500);
      return;
    }
    const list = Array.from(files);
    for (const file of list) {
      const tempId = `drop_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      let activeId = tempId;
      upsertDesktopUpload({
        reqId: tempId,
        direction: 'upload',
        name: file.name,
        doneBytes: 0,
        totalBytes: file.size,
        speedMBps: 0,
        status: 'active',
      });
      try {
        await client.uploadFile(file, '__DESKTOP__', (p) => {
          if (activeId !== p.reqId) {
            removeDesktopUpload(activeId);
            activeId = p.reqId;
          }
          upsertDesktopUpload({ ...p, status: 'active' });
        });
        upsertDesktopUpload({
          reqId: activeId,
          direction: 'upload',
          name: file.name,
          doneBytes: file.size,
          totalBytes: file.size,
          speedMBps: 0,
          status: 'done',
        });
        window.setTimeout(() => removeDesktopUpload(activeId), 4200);
      } catch (err: any) {
        upsertDesktopUpload({
          reqId: activeId,
          direction: 'upload',
          name: file.name,
          doneBytes: 0,
          totalBytes: file.size,
          speedMBps: 0,
          status: 'error',
          error: err?.message || '上传失败',
        });
        window.setTimeout(() => removeDesktopUpload(activeId), 6000);
      }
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
    if (readOnlyRef.current || !controlCapturedRef.current) return;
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
    if (readOnlyRef.current) return;
    if (!controlCapturedRef.current) {
      toggleCaptureControl(true);
      return;
    }
    desktopPaneRef.current?.focus();
    const pt = getNormalizedCoords(e.clientX, e.clientY);
    if (pt) clientRef.current?.sendMouseButton(mapButton(e.button), true, pt.x, pt.y);
  };

  const handleMouseUp = (e: React.MouseEvent) => {
    if (readOnlyRef.current || !controlCapturedRef.current) return;
    e.preventDefault();
    const pt = getNormalizedCoords(e.clientX, e.clientY);
    if (pt) clientRef.current?.sendMouseButton(mapButton(e.button), false, pt.x, pt.y);
  };

  const handleWheel = (e: React.WheelEvent) => {
    if (readOnlyRef.current || !controlCapturedRef.current) return;
    e.preventDefault();
    const dy = e.deltaY > 0 ? -120 : e.deltaY < 0 ? 120 : 0;
    const dx = e.deltaX > 0 ? 120 : e.deltaX < 0 ? -120 : 0;
    clientRef.current?.sendMouseWheel(dx, dy);
  };

  const updateVirtualCursor = (nx: number, ny: number) => {
    if (readOnlyRef.current) return;
    const cx = Math.min(1, Math.max(0, nx));
    const cy = Math.min(1, Math.max(0, ny));
    virtualCursorRef.current = { x: cx, y: cy };
    setVirtualCursor({ x: cx, y: cy });
    clientRef.current?.sendMouseMove(cx, cy);
  };

  const handleTouchStart = (e: React.TouchEvent) => {
    if (readOnlyRef.current || !controlCapturedRef.current) return;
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
    if (readOnlyRef.current || !controlCapturedRef.current) return;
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
    if (readOnlyRef.current || !controlCapturedRef.current) return;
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
    if (inputOnlyRef.current) {
      setKvmKeyCount((c) => c + 1);
      setKvmLastKey(e.key === ' ' ? 'Space' : e.key || e.code);
    }
  };

  // Virtual KVM Pad handlers (Pointer Lock relative mouse + non-PointerLock drag/touchpad fallback)
  const requestKvmPointerLock = () => {
    if (!controlCapturedRef.current) {
      toggleCaptureControl(true);
    }
    kvmPadRef.current?.focus();
    try {
      const el = kvmPadRef.current as any;
      if (el && typeof el.requestPointerLock === 'function' && document.pointerLockElement !== el) {
        const res = el.requestPointerLock();
        if (res && typeof res.catch === 'function') {
          res.catch(() => {});
        }
      }
    } catch {}
  };

  const moveVirtualCursorByDelta = (dx: number, dy: number) => {
    const sens = kvmSensitivityRef.current;
    const baseW = Math.max(640, frameSize.w || 1920);
    const baseH = Math.max(360, frameSize.h || 1080);
    const cur = virtualCursorRef.current;
    const nx = Math.min(1, Math.max(0, cur.x + (dx * sens) / baseW));
    const ny = Math.min(1, Math.max(0, cur.y + (dy * sens) / baseH));
    virtualCursorRef.current = { x: nx, y: ny };
    setVirtualCursor({ x: nx, y: ny });
    clientRef.current?.sendMouseMove(nx, ny);
    setKvmMouseCount((c) => c + 1);
  };

  const handleKvmMouseMove = (e: React.MouseEvent) => {
    if (!controlCapturedRef.current) return;
    if (pointerLockedRef.current) {
      if (e.movementX !== 0 || e.movementY !== 0) {
        moveVirtualCursorByDelta(e.movementX, e.movementY);
      }
      return;
    }
    if (kvmDragRef.current.active) {
      const dx = e.clientX - kvmDragRef.current.lastX;
      const dy = e.clientY - kvmDragRef.current.lastY;
      kvmDragRef.current.lastX = e.clientX;
      kvmDragRef.current.lastY = e.clientY;
      kvmDragRef.current.moved += Math.hypot(dx, dy);
      if (dx !== 0 || dy !== 0) {
        const padRect = kvmPadRef.current?.getBoundingClientRect();
        const scaleW = padRect && padRect.width > 0 ? (frameSize.w || 1920) / padRect.width : 1.5;
        const scaleH = padRect && padRect.height > 0 ? (frameSize.h || 1080) / padRect.height : 1.5;
        moveVirtualCursorByDelta(dx * scaleW, dy * scaleH);
      }
    }
  };

  const handleKvmMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    kvmPadRef.current?.focus();
    if (!controlCapturedRef.current) {
      toggleCaptureControl(true);
      return;
    }
    if (pointerLockedRef.current) {
      const cur = virtualCursorRef.current;
      clientRef.current?.sendMouseButton(mapButton(e.button), true, cur.x, cur.y);
      setKvmMouseCount((c) => c + 1);
      return;
    }
    if (e.button === 2) {
      const cur = virtualCursorRef.current;
      clientRef.current?.sendMouseButton('right', true, cur.x, cur.y);
      setKvmMouseCount((c) => c + 1);
      return;
    }
    kvmDragRef.current = { active: true, lastX: e.clientX, lastY: e.clientY, moved: 0 };
  };

  const handleKvmMouseUp = (e: React.MouseEvent) => {
    if (!controlCapturedRef.current) return;
    e.preventDefault();
    if (pointerLockedRef.current) {
      const cur = virtualCursorRef.current;
      clientRef.current?.sendMouseButton(mapButton(e.button), false, cur.x, cur.y);
      return;
    }
    if (e.button === 2) {
      const cur = virtualCursorRef.current;
      clientRef.current?.sendMouseButton('right', false, cur.x, cur.y);
      return;
    }
    const wasMoved = kvmDragRef.current.moved;
    kvmDragRef.current.active = false;
    // Simple click without dragging -> request Pointer Lock for full relative mouse control
    if (wasMoved < 6) {
      requestKvmPointerLock();
    }
  };

  const handleKvmWheel = (e: React.WheelEvent) => {
    if (!controlCapturedRef.current) return;
    e.preventDefault();
    const dy = e.deltaY > 0 ? -120 : e.deltaY < 0 ? 120 : 0;
    const dx = e.deltaX > 0 ? 120 : e.deltaX < 0 ? -120 : 0;
    clientRef.current?.sendMouseWheel(dx, dy);
    setKvmMouseCount((c) => c + 1);
  };

  const handleKvmTouchStart = (e: React.TouchEvent) => {
    if (!controlCapturedRef.current) return;
    const ts = touchStateRef.current;
    ts.count = e.touches.length;
    ts.startTime = performance.now();
    ts.moved = 0;
    if (e.touches.length === 1) {
      const t = e.touches[0];
      ts.startX = t.clientX;
      ts.startY = t.clientY;
      ts.lastX = t.clientX;
      ts.lastY = t.clientY;
      if (ts.startTime - ts.lastTapTime < 280) {
        const cur = virtualCursorRef.current;
        clientRef.current?.sendMouseButton('left', true, cur.x, cur.y);
        ts.dragging = true;
      }
    } else if (e.touches.length === 2) {
      if (ts.dragging) {
        const cur = virtualCursorRef.current;
        clientRef.current?.sendMouseButton('left', false, cur.x, cur.y);
        ts.dragging = false;
      }
      const midX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
      const midY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
      ts.lastX = midX;
      ts.lastY = midY;
    }
  };

  const handleKvmTouchMove = (e: React.TouchEvent) => {
    if (!controlCapturedRef.current) return;
    const ts = touchStateRef.current;
    const rect = kvmPadRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return;

    if (e.touches.length === 1) {
      const t = e.touches[0];
      const dx = t.clientX - ts.lastX;
      const dy = t.clientY - ts.lastY;
      ts.moved += Math.hypot(dx, dy);
      ts.lastX = t.clientX;
      ts.lastY = t.clientY;
      const sens = kvmSensitivityRef.current;
      const cur = virtualCursorRef.current;
      updateVirtualCursor(cur.x + (dx * sens) / rect.width, cur.y + (dy * sens) / rect.height);
      setKvmMouseCount((c) => c + 1);
    } else if (e.touches.length === 2) {
      const midX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
      const midY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
      const dy = midY - ts.lastY;
      ts.moved += Math.hypot(midX - ts.lastX, dy);
      ts.lastX = midX;
      ts.lastY = midY;
      if (Math.abs(dy) > 3) {
        clientRef.current?.sendMouseWheel(0, dy > 0 ? 120 : -120);
        setKvmMouseCount((c) => c + 1);
      }
    }
  };

  const handleKvmTouchEnd = (e: React.TouchEvent) => {
    if (!controlCapturedRef.current) return;
    const ts = touchStateRef.current;
    const elapsed = performance.now() - ts.startTime;
    const cur = virtualCursorRef.current;
    if (ts.dragging && e.touches.length === 0) {
      clientRef.current?.sendMouseButton('left', false, cur.x, cur.y);
      ts.dragging = false;
      return;
    }
    if (e.touches.length === 0 && elapsed < 260 && ts.moved < 12) {
      if (ts.count >= 2) {
        clientRef.current?.sendMouseButton('right', true, cur.x, cur.y);
        clientRef.current?.sendMouseButton('right', false, cur.x, cur.y);
      } else {
        clientRef.current?.sendMouseButton('left', true, cur.x, cur.y);
        clientRef.current?.sendMouseButton('left', false, cur.x, cur.y);
        ts.lastTapTime = performance.now();
      }
      setKvmMouseCount((c) => c + 1);
    }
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

  const enterKvmFullscreenLock = async () => {
    if (!controlCapturedRef.current) {
      toggleCaptureControl(true);
    }
    try {
      if (!document.fullscreenElement && rootRef.current) {
        await rootRef.current.requestFullscreen();
        setIsFullscreen(true);
      }
      const locked = await lockBrowserKeyboard();
      setKeyboardLocked(locked);
    } catch {}
    requestKvmPointerLock();
  };

  const toggleFullscreen = async () => {
    if (!document.fullscreenElement && rootRef.current) {
      await rootRef.current.requestFullscreen().catch(() => {});
      setIsFullscreen(true);
      const locked = await lockBrowserKeyboard();
      setKeyboardLocked(locked);
    } else if (document.fullscreenElement) {
      unlockBrowserKeyboard();
      setKeyboardLocked(false);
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
        return { text: 'ECS 中继', icon: Wifi, cls: 'bg-secondary text-foreground/90 border-border' };
      case 'wss-fallback':
        return { text: 'WSS 终端', icon: Wifi, cls: 'bg-secondary text-foreground/90 border-border' };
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
    setShowAudioMenu(false);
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

  const effectiveHudShown =
    activeView === 'terminal' ||
    inputOnly ||
    hudPinned ||
    hudVisible ||
    showSettings ||
    showClipboard ||
    showHotkeys ||
    showNativeRemote ||
    showAudioMenu;

  return (
    <div ref={rootRef} className="fixed inset-0 z-40 flex flex-col bg-background select-none overflow-hidden">
      {/* Hidden live WebRTC audio player (system audio / remote mic) */}
      <audio ref={audioElRef} autoPlay playsInline className="hidden" />
      {/* Subtle top-center pull-tab when HUD is hidden (click or press Ctrl+Alt+H to reveal) */}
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

      {/* Top Control HUD (floats over desktop when auto-hide is enabled so screen height stays 100%) */}
      {effectiveHudShown && (
        <div
          className={`${
            activeView !== 'terminal' && !hudPinned
              ? 'absolute top-0 inset-x-0 z-40 bg-card/92 backdrop-blur-md shadow-2xl'
              : 'relative bg-card'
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

          {(readOnly || guestBanner) && (
            <span
              className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full border text-[11px] font-medium ${
                readOnly
                  ? 'border-border bg-secondary text-foreground/90'
                  : 'border-amber-500/45 bg-amber-500/15 text-amber-200'
              }`}
            >
              <Eye className="w-3 h-3" />
              {readOnly ? '访客仅观看模式' : '访客控制会话'}
              {guestBanner?.label ? ` · ${guestBanner.label}` : ''}
              {guestBanner ? ` · 剩余 ${guestRemainingMinutes} 分钟` : ''}
            </span>
          )}

          {/* Direct multi-monitor switcher + open monitor in new tab/window */}
          {activeView !== 'terminal' && screens.length > 1 && (
            <div className="inline-flex items-center gap-1 rounded-lg bg-slate-900/90 p-0.5 border border-slate-700/80">
              {screens.map((sc) => (
                <div key={sc.index} className="inline-flex items-center">
                  <button
                    onClick={() => applyVideoPreset({ display: sc.index })}
                    className={`px-2 py-1 rounded-l-md text-[11px] font-medium transition ${
                      videoPreset.display === sc.index
                        ? 'bg-primary text-primary-foreground'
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
                        ? 'bg-primary hover:bg-primary text-primary-foreground'
                        : 'text-slate-400 hover:bg-slate-800 hover:text-primary-foreground'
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
                  {stats.width > 0 && stats.height > 0 && (
                    <>
                      <span className="text-slate-600">·</span>
                      <span className="text-cyan-300">
                        {stats.width}×{stats.height}
                      </span>
                    </>
                  )}
                  <span className="text-slate-600">·</span>
                  <span className="text-foreground/90">{stats.fps}fps</span>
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
          {/* Prominent Input-Only KVM Mode Toggle */}
          {!readOnly && activeView !== 'terminal' && (
            <button
              onClick={() => toggleInputOnly()}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-[11px] font-medium transition ${
                inputOnly
                  ? 'border-emerald-500/50 bg-emerald-600 hover:bg-emerald-500 text-white shadow-sm'
                  : 'border-border bg-secondary hover:bg-accent text-foreground/90'
              }`}
              title={
                inputOnly
                  ? '恢复远端桌面实时画面传输'
                  : '暂停视频画面传输（0 Mbps 视频流量），切换为纯键鼠 KVM 控制模式'
              }
            >
              {inputOnly ? (
                <>
                  <Video className="w-3.5 h-3.5" />
                  <span>恢复画面</span>
                </>
              ) : (
                <>
                  <VideoOff className="w-3.5 h-3.5" />
                  <span>仅键鼠</span>
                </>
              )}
            </button>
          )}

          {/* Live Audio Pill / Dropdown (System Audio + Remote Mic) */}
          {activeView !== 'terminal' && (
            <button
              onClick={() => {
                const next = !showAudioMenu;
                closeAllPopovers();
                setShowAudioMenu(next);
              }}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-[11px] font-medium transition ${
                audioMode !== 'off'
                  ? audioError
                    ? 'border-amber-500/50 bg-amber-500/15 text-amber-300'
                    : 'border-emerald-500/45 bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25'
                  : 'border-slate-700/80 bg-slate-800 hover:bg-slate-700 text-slate-300'
              }`}
              title="远端实时声音（系统声音 / 远端麦克风 / 混音）"
            >
              {audioMode === 'off' ? (
                <VolumeX className="w-3.5 h-3.5 text-slate-400" />
              ) : audioMode === 'mic' ? (
                <Mic className="w-3.5 h-3.5" />
              ) : (
                <Volume2 className="w-3.5 h-3.5" />
              )}
              <span>{AUDIO_MODE_LABELS[audioMode]}</span>
            </button>
          )}

          {/* File Manager Drawer Toggle */}
          {!readOnly && (
            <button
              onClick={() => {
                closeAllPopovers();
                setShowFileManager((v) => !v);
              }}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-[11px] font-medium transition ${
                showFileManager
                  ? 'border-border bg-primary text-primary-foreground shadow-sm'
                  : 'border-slate-700/80 bg-slate-800 hover:bg-slate-700 text-slate-200'
              }`}
              title="打开远端文件管理（浏览、双向传输、拖拽上传）"
            >
              <FolderOpen className={`w-3.5 h-3.5 ${showFileManager ? 'text-white' : 'text-foreground/90'}`} />
              <span>文件</span>
            </button>
          )}

          {/* Privacy Mode (Remote Black Screen) Toggle */}
          {!readOnly && activeView !== 'terminal' && (
            <button
              onClick={() => togglePrivacyMode()}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-[11px] font-medium transition ${
                privacyEnabled
                  ? 'border-amber-400/60 bg-amber-500/20 text-amber-200 hover:bg-amber-500/30 shadow-sm'
                  : 'border-slate-700/80 bg-slate-800 hover:bg-slate-700 text-slate-300'
              }`}
              title={privacyEnabled ? '点击关闭远端黑屏防窥模式' : '开启远端黑屏防窥模式（防止现场旁人偷窥）'}
            >
              {privacyEnabled ? (
                <Shield className="w-3.5 h-3.5 text-amber-300" />
              ) : (
                <EyeOff className="w-3.5 h-3.5 text-slate-400" />
              )}
              <span>隐私防窥</span>
            </button>
          )}

          {/* Capture / Release Control button (Ctrl+Alt+Q) */}
          {!readOnly && activeView !== 'terminal' && (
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
          {activeView !== 'terminal' && !inputOnly && (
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
          {activeView !== 'terminal' && !inputOnly && (
            <button
              onClick={() => {
                const next = !showSettings;
                closeAllPopovers();
                setShowSettings(next);
              }}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700/80 transition"
              title="调节帧率、画质与缩放比例"
            >
              <Sliders className="w-3.5 h-3.5 text-foreground/90" />
              <span className="font-mono text-[11px]">
                {videoPreset.fps}fps · {videoPreset.quality}%
              </span>
            </button>
          )}

          {/* View mode switcher */}
          {!readOnly && ticket.device.has_display && (
            <div className="inline-flex rounded-lg bg-slate-900 p-0.5 border border-slate-800">
              <button
                onClick={() => {
                  setActiveView('desktop');
                  if (!videoPreset.enabled && !inputOnlyRef.current) applyVideoPreset({ enabled: true });
                }}
                className={`inline-flex items-center gap-1 px-2 py-1 rounded-md transition ${
                  activeView === 'desktop' ? 'bg-primary text-primary-foreground' : 'text-slate-400 hover:text-primary-foreground'
                }`}
              >
                <Monitor className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">桌面</span>
              </button>
              <button
                onClick={() => setActiveView('terminal')}
                className={`inline-flex items-center gap-1 px-2 py-1 rounded-md transition ${
                  activeView === 'terminal' ? 'bg-primary text-primary-foreground' : 'text-slate-400 hover:text-primary-foreground'
                }`}
              >
                <Terminal className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">终端/SSH</span>
              </button>
              <button
                onClick={() => {
                  setActiveView('split');
                  if (!videoPreset.enabled && !inputOnlyRef.current) applyVideoPreset({ enabled: true });
                }}
                className={`hidden md:inline-flex items-center gap-1 px-2 py-1 rounded-md transition ${
                  activeView === 'split' ? 'bg-primary text-primary-foreground' : 'text-slate-400 hover:text-primary-foreground'
                }`}
              >
                分屏
              </button>
            </div>
          )}

          {/* Native OS Remote (RDP / VNC) button */}
          {!readOnly && (
            <button
              onClick={() => {
                const next = !showNativeRemote;
                closeAllPopovers();
                setShowNativeRemote(next);
              }}
              className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 transition"
              title="使用系统自带远程桌面（Windows RDP 3389 / macOS 屏幕共享 VNC 5900）"
            >
              <Laptop className="w-3.5 h-3.5 text-foreground/90" />
              <span className="hidden md:inline text-[11px]">系统原生远程</span>
            </button>
          )}

          {!readOnly && activeView !== 'terminal' && (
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

      {/* Popover: Live Audio (System Audio + Remote Mic + Volume) */}
      {showAudioMenu && (
        <div className="absolute right-3 top-12 z-50 w-72 max-w-[94vw] rounded-xl border border-slate-700 bg-secondary p-3.5 shadow-2xl space-y-3 text-xs">
          <div className="flex items-center justify-between font-medium text-white">
            <span className="inline-flex items-center gap-1.5">
              <Volume2 className="w-3.5 h-3.5 text-emerald-400" />
              远端实时音频传输
            </span>
            <button onClick={() => setShowAudioMenu(false)}>
              <X className="w-3.5 h-3.5 text-slate-400" />
            </button>
          </div>

          <div className="grid grid-cols-2 gap-1.5">
            {(
              [
                { id: 'off', label: '静音' },
                { id: 'system', label: '系统声音' },
                { id: 'mic', label: '远端麦克风' },
                { id: 'both', label: '系统+麦' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                onClick={() => selectAudioMode(opt.id)}
                className={`py-1.5 px-2.5 rounded-lg border text-[11px] font-medium transition ${
                  audioMode === opt.id
                    ? opt.id === 'off'
                      ? 'bg-slate-700 border-slate-500 text-white'
                      : 'bg-emerald-600 border-emerald-500 text-white'
                    : 'bg-slate-800/90 border-slate-700 text-slate-300 hover:bg-slate-700'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <div className="space-y-1">
            <div className="flex items-center justify-between text-[11px] text-slate-400">
              <span>播放音量</span>
              <span className="font-mono text-slate-200">{Math.round(audioVolume * 100)}%</span>
            </div>
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={audioVolume}
              onChange={(e) => {
                const v = parseFloat(e.target.value);
                setAudioVolume(v);
                audioVolumeRef.current = v;
                if (audioElRef.current) audioElRef.current.volume = v;
              }}
              className="w-full accent-emerald-500 cursor-pointer"
            />
          </div>

          {audioStatusMsg && (
            <div
              className={`rounded-lg border px-2.5 py-2 text-[11px] leading-relaxed ${
                audioError
                  ? 'border-amber-500/40 bg-amber-500/10 text-amber-200'
                  : audioActive
                  ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-200'
                  : 'border-slate-700 bg-slate-900 text-slate-300'
              }`}
            >
              {audioStatusMsg}
            </div>
          )}
        </div>
      )}

      {/* Popover: Native OS Remote (RDP 3389 / VNC 5900) */}
      {showNativeRemote && (
        <div className="absolute right-3 top-12 z-50 w-96 max-w-[94vw] rounded-xl border border-slate-700 bg-secondary p-4 shadow-2xl space-y-3 text-xs">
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
              <div className="rounded-lg border border-border bg-slate-950/80 p-2.5 space-y-1.5">
                <div className="flex items-center justify-between text-[11px] text-foreground/90 font-medium">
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
              <div className="flex items-center justify-between text-[11px] text-foreground/90 font-medium">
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
        <div className="absolute right-3 top-12 z-50 w-60 rounded-xl border border-slate-700 bg-secondary p-3 shadow-2xl space-y-2">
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
                className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-primary text-slate-200 hover:text-primary-foreground text-xs transition"
              >
                {hk.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Popover: Clipboard */}
      {showClipboard && (
        <div className="absolute right-3 top-12 z-50 w-72 rounded-xl border border-slate-700 bg-secondary p-3 shadow-2xl space-y-2">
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
            className="w-full rounded-lg border border-slate-700 bg-slate-950 p-2 text-xs text-slate-100 focus:border-foreground/40 focus:outline-none"
          />
          <button
            onClick={() => {
              if (clipText) {
                clientRef.current?.sendClipboard(clipText);
                setShowClipboard(false);
              }
            }}
            className="w-full inline-flex items-center justify-center gap-1.5 py-1.5 rounded-lg bg-primary hover:bg-primary/90 text-primary-foreground text-xs font-medium"
          >
            <Send className="w-3.5 h-3.5" />
            同步到远端
          </button>
        </div>
      )}

      {/* Popover: Fine-grained Quality, FPS, Scale & Multi-Monitor */}
      {showSettings && (
        <div className="absolute right-3 top-12 z-50 w-80 max-w-[94vw] max-h-[82vh] overflow-y-auto rounded-xl border border-slate-700 bg-secondary p-4 shadow-2xl space-y-3.5 text-xs">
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

          <label className="flex items-center justify-between rounded-lg bg-slate-900/80 border border-slate-800 px-2.5 py-1.5 text-[11px] text-slate-300 cursor-pointer">
            <span>外网弱网自动降级分辨率 (ABR 4K→1080p→720p)</span>
            <input
              type="checkbox"
              checked={autoAbr}
              onChange={(e) => setAutoAbr(e.target.checked)}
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
                          ? 'bg-primary border-foreground/50 text-primary-foreground'
                          : 'bg-slate-800 border-slate-700 text-slate-300 hover:bg-slate-700'
                      }`}
                    >
                      屏 {sc.index + 1} · {sc.width}×{sc.height}
                    </button>
                    <button
                      onClick={() => openDisplayInNewWindow(sc.index)}
                      className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg border border-slate-700 bg-slate-800 hover:bg-slate-700 text-foreground/90"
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
                      ? 'bg-primary border-foreground/50 text-primary-foreground'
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
                      ? 'bg-primary border-foreground/50 text-primary-foreground'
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
                      ? 'bg-primary border-foreground/50 text-primary-foreground'
                      : 'bg-slate-800 border-slate-700 text-slate-300'
                  }`}
                >
                  {q}%
                </button>
              ))}
            </div>
          </div>

          <div>
            {(() => {
              const activeSc = screens[videoPreset.display] || screens[0];
              const nativeW = activeSc?.width || frameSize.w || 1920;
              const nativeH = activeSc?.height || frameSize.h || 1080;
              const outW = Math.max(320, Math.floor(nativeW * videoPreset.scale) & ~1);
              const outH = Math.max(240, Math.floor(nativeH * videoPreset.scale) & ~1);
              const targets = [
                { label: '540p', h: 540 },
                { label: '720p', h: 720 },
                { label: '1080p', h: 1080 },
                { label: '1440p', h: 1440 },
                { label: '原生', h: nativeH },
              ].filter((t) => t.label === '原生' || t.h < nativeH - 40);
              return (
                <>
                  <label className="block text-slate-400 mb-1">
                    输出分辨率降级（当前 <span className="text-foreground/90 font-mono">{outW}×{outH}</span> / 原生 {nativeW}×{nativeH}）
                  </label>
                  <div className="flex flex-wrap gap-1 mb-1.5">
                    {targets.map((t) => {
                      const targetScale =
                        t.label === '原生'
                          ? 1.0
                          : Math.min(1, Math.max(0.25, Number((t.h / nativeH).toFixed(3))));
                      const isCur = Math.abs(outH - t.h) <= 24;
                      return (
                        <button
                          key={t.label}
                          onClick={() => applyVideoPreset({ scale: targetScale })}
                          className={`flex-1 min-w-[52px] py-1 rounded border font-mono text-[11px] transition ${
                            isCur
                              ? 'bg-emerald-600 border-emerald-500 text-white'
                              : 'bg-slate-800 border-slate-700 text-slate-300 hover:bg-slate-700'
                          }`}
                        >
                          {t.label}
                        </button>
                      );
                    })}
                  </div>
                  <div className="grid grid-cols-5 gap-1">
                    {[0.25, 0.35, 0.5, 0.75, 1.0].map((sc) => (
                      <button
                        key={sc}
                        onClick={() => applyVideoPreset({ scale: sc })}
                        className={`py-1 rounded border font-mono text-[10px] ${
                          Math.abs(videoPreset.scale - sc) < 0.03
                            ? 'bg-primary border-foreground/50 text-primary-foreground'
                            : 'bg-slate-900 border-slate-800 text-slate-400 hover:bg-slate-800'
                        }`}
                      >
                        {Math.round(sc * 100)}%
                      </button>
                    ))}
                  </div>
                </>
              );
            })()}
          </div>

          <div>
            <label className="block text-slate-400 mb-1">远端实时音频（系统声音 / 远端麦）</label>
            <div className="grid grid-cols-4 gap-1">
              {(['off', 'system', 'mic', 'both'] as const).map((m) => (
                <button
                  key={m}
                  onClick={() => selectAudioMode(m)}
                  className={`py-1 rounded border text-[11px] transition ${
                    audioMode === m
                      ? m === 'off'
                        ? 'bg-slate-700 border-slate-500 text-white'
                        : 'bg-emerald-600 border-emerald-500 text-white'
                      : 'bg-slate-800 border-slate-700 text-slate-300'
                  }`}
                >
                  {AUDIO_MODE_LABELS[m]}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="block text-slate-400 mb-1">脱离控制 / 退出锁键快捷键（全局生效）</label>
            <div className="flex flex-wrap gap-1 mb-1.5">
              {PRESET_RELEASE_HOTKEYS.map((hk) => (
                <button
                  key={hk.label}
                  type="button"
                  onClick={() => applyReleaseHotkey(hk)}
                  className={`px-2 py-1 rounded border text-[10px] font-mono transition ${
                    releaseHotkey.label === hk.label
                      ? 'bg-primary border-foreground/50 text-primary-foreground'
                      : 'bg-slate-800 border-slate-700 text-slate-300 hover:bg-slate-700'
                  }`}
                >
                  {hk.label}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={() => setRecordingHotkey((r) => !r)}
              className={`w-full py-1.5 rounded-lg border text-[11px] font-medium transition ${
                recordingHotkey
                  ? 'bg-amber-500/20 border-amber-400 text-amber-200 animate-pulse'
                  : 'bg-slate-800 border-slate-700 text-slate-200 hover:bg-slate-700'
              }`}
            >
              {recordingHotkey
                ? '请按下新的组合键（如 Ctrl+Shift+F12，按 Esc 取消）...'
                : `录制自定义退出组合键（当前: ${releaseHotkey.label}）`}
            </button>
          </div>

          <div>
            <label className="block text-slate-400 mb-1">视频编码器</label>
            <div className="grid grid-cols-3 gap-1.5">
              {(
                [
                  { id: 'auto', label: '自动' },
                  { id: 'h264', label: 'H.264' },
                  { id: 'av1', label: 'AV1 (省流35%)' },
                ] as const
              ).map((c) => (
                <button
                  key={c.id}
                  onClick={() => applyVideoPreset({ codec: c.id })}
                  className={`py-1.5 px-1 rounded-lg border text-[11px] font-medium transition ${
                    (videoPreset.codec || 'auto') === c.id
                      ? c.id === 'av1'
                        ? 'bg-primary border-foreground/50 text-primary-foreground'
                        : 'bg-primary border-foreground/50 text-primary-foreground'
                      : 'bg-slate-800 border-slate-700 text-slate-300 hover:bg-slate-700'
                  }`}
                >
                  {c.label}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="flex items-center justify-between rounded-lg bg-slate-900/80 border border-slate-800 px-2.5 py-1.5 text-[11px] text-slate-300 cursor-pointer">
              <span>静止画面智能省流 (VBR)</span>
              <input
                type="checkbox"
                checked={Boolean(videoPreset.idle_save)}
                onChange={(e) => applyVideoPreset({ idle_save: e.target.checked })}
              />
            </label>
            <label className="flex items-center justify-between rounded-lg bg-slate-900/80 border border-slate-800 px-2.5 py-1.5 text-[11px] text-slate-300 cursor-pointer">
              <span>清晰文字模式 (高码锐化)</span>
              <input
                type="checkbox"
                checked={Boolean(videoPreset.text_sharp)}
                onChange={(e) => applyVideoPreset({ text_sharp: e.target.checked })}
              />
            </label>
          </div>

          {/* Privacy Mode control inside Settings */}
          {!readOnly && (
          <div className="rounded-lg border border-slate-800 bg-slate-900/70 p-2.5 space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-[11px] text-slate-200 font-medium">
                <EyeOff className="w-3.5 h-3.5 text-amber-400" />
                远端黑屏防窥模式
              </span>
              <button
                type="button"
                onClick={() => togglePrivacyMode()}
                className={`px-2.5 py-1 rounded-md text-[11px] font-medium border transition ${
                  privacyEnabled
                    ? 'bg-amber-500/20 border-amber-400/60 text-amber-200 hover:bg-amber-500/30'
                    : 'bg-slate-800 border-slate-700 text-slate-300 hover:bg-slate-700'
                }`}
              >
                {privacyEnabled ? '已开启 · 关闭' : '开启防窥'}
              </button>
            </div>
            {privacyStatusMsg && (
              <div
                className={`text-[10px] ${
                  privacyError ? 'text-rose-300' : privacyEnabled ? 'text-amber-300/90' : 'text-slate-400'
                }`}
              >
                {privacyStatusMsg}
              </div>
            )}
          </div>
          )}

          {/* Windows Temporary Physical Resolution Switching */}
          {!readOnly && (ticket.device.os || '').toLowerCase() === 'windows' && (() => {
            const curSc = screens[videoPreset.display] || screens[0];
            const curPhysW = physicalDisplayInfo?.width || curSc?.width || 0;
            const curPhysH = physicalDisplayInfo?.height || curSc?.height || 0;
            const nativePhysW = physicalDisplayInfo?.nativeWidth || curPhysW;
            const nativePhysH = physicalDisplayInfo?.nativeHeight || curPhysH;
            const is1080 = curPhysW === 1920 && curPhysH === 1080 && (nativePhysW !== 1920 || nativePhysH !== 1080);
            const is720 = curPhysW === 1280 && curPhysH === 720 && (nativePhysW !== 1280 || nativePhysH !== 720);
            const isSwitched = nativePhysW > 0 && nativePhysH > 0 && (curPhysW !== nativePhysW || curPhysH !== nativePhysH);
            const nativeLabel = nativePhysH >= 2100 ? '4K' : nativePhysH >= 1400 ? '2K' : nativePhysH > 0 ? `${nativePhysH}p` : '原生';
            return (
            <div className="rounded-lg border border-border bg-secondary/[0.05] p-2.5 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-foreground/90">Windows 临时物理分辨率切换</span>
                {curPhysW > 0 && curPhysH > 0 && (
                  <span className="font-mono text-[10px] text-foreground/90/90">
                    {curPhysW}×{curPhysH}
                    {isSwitched ? ` (原生 ${nativePhysW}×${nativePhysH})` : ''}
                  </span>
                )}
              </div>
              <div className="grid grid-cols-3 gap-1.5">
                <button
                  type="button"
                  onClick={() =>
                    requestDisplayMode({ display: videoPreset.display, width: 1920, height: 1080 })
                  }
                  className={`py-1.5 px-1.5 rounded-lg border text-[11px] font-medium transition ${
                    is1080
                      ? 'bg-primary border-foreground/50 text-primary-foreground shadow-sm'
                      : 'border-slate-700 bg-slate-800 hover:bg-primary hover:border-foreground/30 text-slate-200 hover:text-primary-foreground'
                  }`}
                >
                  系统 1080p
                </button>
                <button
                  type="button"
                  onClick={() =>
                    requestDisplayMode({ display: videoPreset.display, width: 1280, height: 720 })
                  }
                  className={`py-1.5 px-1.5 rounded-lg border text-[11px] font-medium transition ${
                    is720
                      ? 'bg-primary border-foreground/50 text-primary-foreground shadow-sm'
                      : 'border-slate-700 bg-slate-800 hover:bg-primary hover:border-foreground/30 text-slate-200 hover:text-primary-foreground'
                  }`}
                >
                  系统 720p
                </button>
                <button
                  type="button"
                  onClick={() => requestDisplayMode({ display: videoPreset.display, restore: true })}
                  className={`py-1.5 px-1.5 rounded-lg border text-[11px] font-medium transition ${
                    !isSwitched
                      ? 'border-emerald-400/60 bg-emerald-600/30 text-emerald-100'
                      : 'border-emerald-500/40 bg-emerald-500/15 hover:bg-emerald-600 text-emerald-200 hover:text-white'
                  }`}
                >
                  恢复原生 {nativeLabel}
                </button>
              </div>
              <div className="text-[10px] text-slate-400">切换后自动 1:1 采集，断开会话自动恢复原分辨率</div>
              {displayModeStatus && (
                <div
                  className={`rounded-md border px-2 py-1 text-[10px] ${
                    displayModeStatus.isError
                      ? 'border-rose-500/40 bg-rose-500/10 text-rose-200'
                      : 'border-emerald-500/35 bg-emerald-500/10 text-emerald-200'
                  }`}
                >
                  {displayModeStatus.text}
                </div>
              )}
            </div>
            );
          })()}

          <div>
            <label className="block text-slate-400 mb-1">传输通道模式</label>
            <div className="grid grid-cols-3 gap-1.5">
              {(['auto', 'h264', 'jpeg'] as const).map((m) => (
                <button
                  key={m}
                  onClick={() => applyVideoPreset({ mode: m })}
                  className={`py-1 rounded-lg border uppercase ${
                    videoPreset.mode === m
                      ? 'bg-primary border-foreground/50 text-primary-foreground'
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
      <div
        onDragEnter={(e) => {
          if (readOnly || activeView === 'terminal' || showFileManager) return;
          if (e.dataTransfer?.types?.includes('Files')) {
            e.preventDefault();
            desktopDragDepthRef.current += 1;
            setDesktopDragOver(true);
          }
        }}
        onDragOver={(e) => {
          if (readOnly || activeView === 'terminal' || showFileManager) return;
          if (e.dataTransfer?.types?.includes('Files')) {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
          }
        }}
        onDragLeave={(e) => {
          if (readOnly || activeView === 'terminal' || showFileManager) return;
          e.preventDefault();
          desktopDragDepthRef.current = Math.max(0, desktopDragDepthRef.current - 1);
          if (desktopDragDepthRef.current === 0) setDesktopDragOver(false);
        }}
        onDrop={(e) => {
          if (readOnly || activeView === 'terminal' || showFileManager) return;
          e.preventDefault();
          desktopDragDepthRef.current = 0;
          setDesktopDragOver(false);
          if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
            uploadDroppedToDesktop(e.dataTransfer.files);
          }
        }}
        className="flex-1 min-h-0 min-w-0 flex flex-col md:flex-row relative overflow-hidden"
      >
        {/* Full-viewport Drag & Drop Upload Overlay */}
        {desktopDragOver && !showFileManager && activeView !== 'terminal' && (
          <div className="pointer-events-none absolute inset-3 z-40 rounded-2xl border-2 border-dashed border-foreground/50 bg-background/85 backdrop-blur-md flex flex-col items-center justify-center gap-3 shadow-2xl">
            <div className="w-14 h-14 rounded-2xl bg-secondary border border-border flex items-center justify-center text-foreground/90">
              <Upload className="w-7 h-7" />
            </div>
            <div className="text-base font-semibold text-white">松开鼠标即可上传到远端桌面</div>
            <div className="text-xs text-foreground/90/80">通过 WebRTC P2P 文件通道加密直传至远端桌面目录</div>
          </div>
        )}

        {/* Active Privacy Mode Floating Indicator Badge */}
        {privacyEnabled && activeView !== 'terminal' && (
          <div className="absolute top-3 left-3 z-30 inline-flex items-center gap-2 rounded-full border border-amber-400/50 bg-amber-950/70 px-3 py-1.5 text-[11px] text-amber-200 shadow-xl backdrop-blur">
            <Shield className="w-3.5 h-3.5 text-amber-400" />
            <span className="font-medium">隐私防窥已开启 · 远端黑屏保护中</span>
            <button
              type="button"
              onClick={() => togglePrivacyMode(false)}
              className="px-1.5 py-0.5 rounded-full bg-amber-500/25 hover:bg-amber-500/40 text-amber-100 text-[10px] transition"
            >
              关闭
            </button>
          </div>
        )}

        {/* Floating Desktop Drag-Drop Upload Progress Pill(s) */}
        {desktopUploads.length > 0 && (
          <div className="fixed bottom-4 right-4 z-40 w-72 max-w-[90vw] space-y-2 pointer-events-auto">
            {desktopUploads.map((up) => {
              const pct =
                up.status === 'done'
                  ? 100
                  : up.totalBytes > 0
                  ? Math.min(100, Math.round((up.doneBytes / up.totalBytes) * 100))
                  : 0;
              return (
                <div
                  key={up.reqId}
                  className="rounded-xl border border-slate-700/80 bg-card/95 backdrop-blur-md px-3 py-2.5 shadow-2xl space-y-1.5 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 min-w-0 text-slate-100 font-medium">
                      <Upload className="w-3.5 h-3.5 text-foreground/90 shrink-0" />
                      <span className="truncate" title={up.name}>
                        {up.name}
                      </span>
                    </span>
                    <span className="font-mono text-[10px] shrink-0">
                      {up.status === 'active' && (
                        <span className="text-foreground/90">
                          {up.speedMBps.toFixed(2)} MB/s · {pct}%
                        </span>
                      )}
                      {up.status === 'done' && <span className="text-emerald-400">已传至桌面</span>}
                      {up.status === 'error' && <span className="text-rose-400">失败</span>}
                    </span>
                  </div>
                  <div className="w-full h-1.5 rounded-full bg-slate-800 overflow-hidden">
                    <div
                      style={{ width: `${pct}%` }}
                      className={`h-full rounded-full transition-all duration-150 ${
                        up.status === 'error'
                          ? 'bg-rose-500'
                          : up.status === 'done'
                          ? 'bg-emerald-500'
                          : 'bg-primary'
                      }`}
                    />
                  </div>
                  {up.status === 'error' && up.error && (
                    <div className="text-[10px] text-rose-300 truncate">{up.error}</div>
                  )}
                </div>
              );
            })}
          </div>
        )}
        {errorMsg && (
          <div className="absolute top-3 left-1/2 -translate-x-1/2 z-30 rounded-xl border border-rose-500/50 bg-rose-950/90 px-4 py-2 text-xs text-rose-200 shadow-lg">
            {errorMsg}
          </div>
        )}

        {abrNotice && !errorMsg && (
          <div
            onClick={() => {
              setAbrNotice('');
              if (abrNoticeTimerRef.current !== null) {
                window.clearTimeout(abrNoticeTimerRef.current);
                abrNoticeTimerRef.current = null;
              }
            }}
            title="点击立即关闭提示"
            className="absolute top-12 left-1/2 -translate-x-1/2 z-30 cursor-pointer inline-flex items-center gap-2 rounded-full border border-border bg-card/95 hover:bg-secondary px-4 py-1.5 text-xs text-foreground/90 shadow-xl backdrop-blur transition"
          >
            <span>{abrNotice}</span>
            <X className="w-3 h-3 text-slate-400" />
          </div>
        )}

        {/* Subtle live throughput / FPS / RTT corner pill when HUD is hidden (great for testing presets) */}
        {activeView !== 'terminal' && isConnected && !effectiveHudShown && showStatsOverlay && (
          <div
            onClick={() => setHudVisible(true)}
            title="点击展开顶部控制栏调整画质/帧率"
            className="pointer-events-auto fixed top-2 right-2 z-30 cursor-pointer rounded-lg border border-slate-700/60 bg-slate-950/65 hover:bg-slate-900/90 backdrop-blur px-2.5 py-1 font-mono text-[10px] text-slate-200 flex items-center gap-1.5 transition"
          >
            <span className={activeNetKind === 'lan' ? 'text-emerald-400' : 'text-foreground/90'}>
              {activeNetKind === 'lan' ? 'LAN' : 'WAN'}
            </span>
            {stats.width > 0 && stats.height > 0 && (
              <span className="text-cyan-300">
                {stats.width}×{stats.height}
              </span>
            )}
            <span>{stats.fps}fps</span>
            <span className="text-amber-300">
              {stats.bitrateMbps >= 1 ? `${stats.bitrateMbps.toFixed(1)}Mbps` : `${stats.throughputKBps}KB/s`}
            </span>
            <span className="text-slate-400">{(stats.throughputKBps / 1024).toFixed(2)}MB/s</span>
            <span className="text-emerald-300">{stats.rttMs ? `${stats.rttMs}ms` : ''}</span>
            <span className="text-slate-500">{stats.engine}</span>
          </div>
        )}

        {/* Wayland black-screen hint on Linux when x11grab outputs pure black (< 28 KB/s @ >= 15fps) */}
        {ticket.device.os === 'linux' &&
          !inputOnly &&
          activeView !== 'terminal' &&
          isConnected &&
          stats.fps >= 15 &&
          stats.throughputKBps > 0 &&
          stats.throughputKBps <= 28 && (
            <div className="absolute bottom-4 left-1/2 -translate-x-1/2 z-30 flex flex-wrap items-center gap-2.5 rounded-2xl border border-border bg-card/95 px-4 py-2.5 text-xs text-slate-200 shadow-2xl backdrop-blur">
              <span>检测到 Linux Wayland 桌面黑屏（x11grab 无法抓取 Wayland）</span>
              <a
                href={`/session/rdp/${encodeURIComponent(ticket.device.id)}`}
                className="px-3 py-1 rounded-lg bg-primary hover:bg-primary/90 text-primary-foreground font-medium transition"
              >
                改用网页 RDP（Wayland 原生出图）
              </a>
            </div>
          )}

        {/* Guest Read-Only Floating Top Badge when HUD is hidden */}
        {readOnly && activeView !== 'terminal' && !effectiveHudShown && (
          <div className="pointer-events-none absolute top-3 left-3 z-30 inline-flex items-center gap-1.5 rounded-full border border-border bg-card/90 px-3 py-1 text-[11px] text-foreground/90 shadow-xl backdrop-blur">
            <Eye className="w-3.5 h-3.5 text-foreground/90" />
            <span>
              访客仅观看模式
              {guestBanner ? ` · 剩余 ${guestRemainingMinutes} 分钟` : ''}
            </span>
          </div>
        )}

        {/* Released control floating banner */}
        {!readOnly && activeView !== 'terminal' && isConnected && !controlCaptured && (
          <div
            onClick={() => toggleCaptureControl(true)}
            className="absolute top-3 left-1/2 -translate-x-1/2 z-30 cursor-pointer inline-flex items-center gap-2 rounded-full border border-amber-400/50 bg-amber-950/90 px-4 py-1.5 text-xs text-amber-200 shadow-xl backdrop-blur hover:bg-amber-900/90 transition"
          >
            <Unlock className="w-3.5 h-3.5" />
            <span>已脱离键鼠控制（仅观看模式）— 点击画面或按 {releaseHotkey.label} 恢复控制</span>
          </div>
        )}

        {activeView !== 'terminal' && (
          <div
            ref={desktopPaneRef}
            tabIndex={inputOnly ? -1 : 0}
            onMouseMove={inputOnly ? undefined : handleMouseMove}
            onMouseDown={inputOnly ? undefined : handleMouseDown}
            onMouseUp={inputOnly ? undefined : handleMouseUp}
            onWheel={inputOnly ? undefined : handleWheel}
            onContextMenu={(e) => e.preventDefault()}
            onTouchStart={inputOnly ? undefined : handleTouchStart}
            onTouchMove={inputOnly ? undefined : handleTouchMove}
            onTouchEnd={inputOnly ? undefined : handleTouchEnd}
            style={{ cursor: controlCaptured && !inputOnly ? remoteCursor : 'default' }}
            className={`${
              activeView === 'split'
                ? 'flex-1 md:w-3/5 min-w-0 min-h-0 border-b md:border-b-0 md:border-r border-slate-800'
                : 'flex-1 min-w-0 min-h-0'
            } relative flex ${
              !inputOnly && displayFit === 'actual'
                ? 'items-start justify-start overflow-auto'
                : 'items-center justify-center overflow-hidden'
            } bg-black outline-none touch-none`}
          >
            {!isConnected && (
              <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/70 z-20 gap-3">
                <div className="w-8 h-8 rounded-full border-2 border-foreground border-t-transparent animate-spin" />
                <div className="text-sm text-slate-200">{statusText}</div>
              </div>
            )}

            {/* Keep video/canvas mounted (hidden in KVM mode) so resuming video is instantaneous */}
            <div style={inputOnly ? undefined : frameBoxStyle} className={inputOnly ? 'hidden' : 'relative'}>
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

            {/* Virtual KVM Touchpad & Keyboard Surface (Input-Only Mode) */}
            {inputOnly && (
              <div className="w-full h-full flex flex-col bg-background p-4 sm:p-6 gap-4 overflow-hidden">
                {/* KVM Telemetry Header */}
                <div className="max-w-4xl w-full mx-auto flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border border-slate-800 bg-card/90 px-4 py-3 text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="inline-flex items-center gap-1.5 font-semibold text-white">
                      <MousePointer2 className="w-4 h-4 text-foreground/90" />
                      {ticket.device.name}
                    </span>
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-emerald-500/40 bg-emerald-500/15 text-emerald-300 text-[11px] font-medium">
                      0 Mbps 视频 · 纯控制模式
                    </span>
                    <span className="px-2 py-0.5 rounded-md bg-slate-900 border border-slate-800 font-mono text-[11px] text-emerald-300">
                      RTT {stats.rttMs ? `${stats.rttMs}ms` : '--'}
                    </span>
                    <span className="px-2 py-0.5 rounded-md bg-slate-900 border border-slate-800 font-mono text-[11px] text-slate-400">
                      远端 {frameSize.w}×{frameSize.h}
                    </span>
                  </div>
                  <div className="flex items-center gap-2 font-mono text-[11px] text-slate-300">
                    <span className="px-2 py-0.5 rounded bg-slate-900 border border-slate-800">
                      键盘 <span className="text-foreground/90">{kvmKeyCount}</span>
                    </span>
                    <span className="px-2 py-0.5 rounded bg-slate-900 border border-slate-800">
                      鼠标 <span className="text-foreground/90">{kvmMouseCount}</span>
                    </span>
                    {kvmLastKey && (
                      <span className="px-2 py-0.5 rounded bg-secondary border border-border text-foreground/90">
                        最近按键: {kvmLastKey}
                      </span>
                    )}
                  </div>
                </div>

                {/* Interactive Touchpad & Pointer-Lock Surface */}
                <div
                  ref={kvmPadRef}
                  tabIndex={0}
                  onMouseMove={handleKvmMouseMove}
                  onMouseDown={handleKvmMouseDown}
                  onMouseUp={handleKvmMouseUp}
                  onWheel={handleKvmWheel}
                  onTouchStart={handleKvmTouchStart}
                  onTouchMove={handleKvmTouchMove}
                  onTouchEnd={handleKvmTouchEnd}
                  onContextMenu={(e) => e.preventDefault()}
                  style={{
                    backgroundImage:
                      'radial-gradient(rgba(148, 163, 184, 0.14) 1px, transparent 1px)',
                    backgroundSize: '22px 22px',
                  }}
                  className={`max-w-4xl w-full mx-auto flex-1 min-h-[220px] relative rounded-2xl border-2 transition outline-none overflow-hidden flex flex-col items-center justify-center ${
                    pointerLocked
                      ? 'border-emerald-500/70 bg-card shadow-[0_0_40px_rgba(16,185,129,0.12)] cursor-none'
                      : 'border-slate-700/80 hover:border-border bg-card cursor-crosshair'
                  }`}
                >
                  {/* Virtual Cursor Indicator */}
                  <div
                    style={{
                      left: `${virtualCursor.x * 100}%`,
                      top: `${virtualCursor.y * 100}%`,
                    }}
                    className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 z-10 transition-[left,top] duration-75"
                  >
                    <div
                      className={`w-4 h-4 rounded-full border-2 ${
                        pointerLocked
                          ? 'border-emerald-400 bg-emerald-400/30 shadow-[0_0_12px_#34d399]'
                          : 'border-foreground/50 bg-secondary shadow-[0_0_10px_#38bdf8]'
                      }`}
                    />
                  </div>

                  {/* Center Guidance */}
                  <div className="pointer-events-none text-center px-6 space-y-2.5">
                    <div
                      className={`inline-flex items-center gap-2 px-3 py-1 rounded-full border text-xs font-medium ${
                        pointerLocked
                          ? 'border-emerald-500/45 bg-emerald-500/15 text-emerald-200'
                          : 'border-border bg-secondary text-foreground/90'
                      }`}
                    >
                      <MousePointer2 className="w-3.5 h-3.5" />
                      {keyboardLocked
                        ? `全屏锁键已开启（短按 Esc 直通远端）— 按 ${releaseHotkey.label} 脱离控制`
                        : pointerLocked
                        ? `已锁定鼠标指针 — 按 ${releaseHotkey.label} 脱离（点下方「全屏锁键」可让 Esc 直通远端）`
                        : `全局键盘已开启直通 · 点击此处锁定鼠标（退出组合键: ${releaseHotkey.label}）`}
                    </div>
                    <div className="text-xs text-slate-400">
                      无需点击焦点即可实时透传全部键盘按键 · 双指轻点 = 右键 · 双指上下滑动 = 滚轮
                    </div>
                    <div className="text-[11px] font-mono text-slate-500">
                      虚拟光标位置 ({Math.round(virtualCursor.x * 100)}%, {Math.round(virtualCursor.y * 100)}%)
                    </div>
                  </div>
                </div>

                {/* KVM Quick Control Bar */}
                <div className="max-w-4xl w-full mx-auto flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-800 bg-card/90 px-4 py-2.5 text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        const cur = virtualCursorRef.current;
                        clientRef.current?.sendMouseButton('left', true, cur.x, cur.y);
                        clientRef.current?.sendMouseButton('left', false, cur.x, cur.y);
                        setKvmMouseCount((c) => c + 1);
                        kvmPadRef.current?.focus();
                      }}
                      className="px-3.5 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-100 font-medium transition"
                    >
                      左键
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const cur = virtualCursorRef.current;
                        clientRef.current?.sendMouseButton('right', true, cur.x, cur.y);
                        clientRef.current?.sendMouseButton('right', false, cur.x, cur.y);
                        setKvmMouseCount((c) => c + 1);
                        kvmPadRef.current?.focus();
                      }}
                      className="px-3.5 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-100 font-medium transition"
                    >
                      右键
                    </button>
                    <button
                      type="button"
                      onClick={enterKvmFullscreenLock}
                      className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl border font-medium transition ${
                        keyboardLocked
                          ? 'bg-emerald-600 border-emerald-500 text-primary-foreground'
                          : 'bg-primary hover:bg-primary border-foreground/50 text-primary-foreground'
                      }`}
                      title="进入全屏并启用浏览器 Keyboard Lock，短按 Esc 直接传给远端而不退出"
                    >
                      <Maximize2 className="w-3.5 h-3.5" />
                      {keyboardLocked ? '已全屏锁键 (Esc直通)' : '全屏锁键 (Esc直通)'}
                    </button>
                    <button
                      type="button"
                      onClick={() => toggleInputOnly(false)}
                      className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-primary hover:bg-primary/90 text-primary-foreground font-medium transition"
                    >
                      <Video className="w-3.5 h-3.5" />
                      恢复画面
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        closeAllPopovers();
                        setShowSettings(true);
                      }}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-amber-200 font-mono text-[11px] transition"
                      title="点击修改脱离控制组合键"
                    >
                      <Keyboard className="w-3.5 h-3.5" />
                      退出键: {releaseHotkey.label}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const next = !showClipboard;
                        closeAllPopovers();
                        setShowClipboard(next);
                      }}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 transition"
                    >
                      <Clipboard className="w-3.5 h-3.5" />
                      剪贴板
                    </button>
                  </div>

                  {/* Sensitivity Slider (0.5x - 2.5x) */}
                  <div className="flex items-center gap-2.5">
                    <span className="text-[11px] text-slate-400 shrink-0">灵敏度</span>
                    <input
                      type="range"
                      min={0.5}
                      max={2.5}
                      step={0.1}
                      value={kvmSensitivity}
                      onChange={(e) => setKvmSensitivity(parseFloat(e.target.value))}
                      className="w-28 sm:w-36 accent-sky-500 cursor-pointer"
                    />
                    <span className="font-mono text-[11px] text-foreground/90 w-9 text-right">
                      {kvmSensitivity.toFixed(1)}x
                    </span>
                  </div>
                </div>
              </div>
            )}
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
                  <div className="w-full h-full flex items-center justify-center bg-background text-slate-400 text-xs gap-2">
                    <div className="w-4 h-4 rounded-full border-2 border-foreground border-t-transparent animate-spin" />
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
              <div className="w-full h-full flex items-center justify-center bg-background text-slate-400 text-xs gap-2">
                <div className="w-4 h-4 rounded-full border-2 border-foreground border-t-transparent animate-spin" />
                <span>正在初始化连接...</span>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Mobile Touch Control Bar (Touchpad/Direct switch + Left/Right/DoubleClick + Keyboard + Shortcuts) */}
      {!readOnly && activeView !== 'terminal' && showMobileBar && (
        <div className="border-t border-slate-800 bg-card px-2.5 py-2 space-y-2 shrink-0">
          {showMobileKb && (
            <form onSubmit={sendMobileText} className="flex items-center gap-2">
              <input
                autoFocus
                value={mobileKbText}
                onChange={(e) => setMobileKbText(e.target.value)}
                placeholder="输入英文或中文，点发送直接输入到远端..."
                className="flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white focus:border-foreground/40 focus:outline-none"
              />
              <button
                type="submit"
                className="px-3 py-1.5 rounded-lg bg-primary text-primary-foreground text-xs font-medium shrink-0"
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
                  ? 'bg-primary border-foreground/50 text-primary-foreground'
                  : 'bg-emerald-600 border-emerald-500 text-primary-foreground'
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
              className="px-2.5 py-1.5 rounded-lg bg-secondary text-white shrink-0"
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
      {/* Slide-over Remote File Manager Drawer */}
      {!readOnly && (
        <FileManagerDrawer
          open={showFileManager}
          onClose={() => setShowFileManager(false)}
          client={rtcClient}
          filesReady={filesReady}
          deviceName={ticket.device.name}
          isWindowsHint={(ticket.device.os || '').toLowerCase() === 'windows'}
        />
      )}
    </div>
  );
};
