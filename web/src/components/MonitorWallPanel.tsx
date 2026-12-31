import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Monitor,
  Terminal,
  Share2,
  Power,
  Zap,
  RefreshCw,
  Server,
  Cpu,
  HardDrive,
  MemoryStick,
  Lock,
  Moon,
  RotateCcw,
  PowerOff,
  LayoutGrid,
  WifiOff,
  Clock,
  Play,
  Square,
  Camera,
  ShieldCheck,
} from 'lucide-react';
import { fetchApi } from '../api';
import { RemoteRTCClient, ConnectionRoute, VideoStats } from '../lib/rtcClient';
import { ConnectTicketResponse, DeviceItem, HardwareInfo } from '../types';

interface SnapshotEntry {
  ok: boolean;
  has_display: boolean;
  width?: number;
  height?: number;
  jpeg_b64?: string;
  hardware?: HardwareInfo | null;
  cached?: boolean;
  skipped_busy?: boolean;
  prefer_live_stream?: boolean;
  busy_reason?: string;
  method?: string;
  ts: number;
  loading?: boolean;
  error?: string;
}

interface Props {
  devices: DeviceItem[];
  onRefreshDevices: () => void;
  onConnect: (device: DeviceItem, mode: 'full' | 'terminal' | 'ssh') => void;
  onShareDevice: (device: DeviceItem) => void;
  onWakeDevice: (device: DeviceItem) => Promise<void>;
  onPowerAction: (device: DeviceItem, action: 'lock' | 'sleep' | 'reboot' | 'shutdown') => Promise<void>;
  onToast?: (msg: string) => void;
}

const MAX_CONCURRENT_LIVE_PREVIEWS = 2;

const INTERVAL_OPTIONS = [
  { label: '仅遥测(0开销)', value: 0 },
  { label: '15s 快照', value: 15000 },
  { label: '30s 快照', value: 30000 },
  { label: '60s 快照', value: 60000 },
];

const POWER_ACTIONS: Array<{
  id: 'lock' | 'sleep' | 'reboot' | 'shutdown';
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  danger?: boolean;
}> = [
  { id: 'lock', label: '锁屏', icon: Lock },
  { id: 'sleep', label: '休眠', icon: Moon },
  { id: 'reboot', label: '重启', icon: RotateCcw, danger: true },
  { id: 'shutdown', label: '关机', icon: PowerOff, danger: true },
];

function formatUptime(sec?: number): string {
  if (!sec || sec <= 0) return '-';
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d}天 ${h}时`;
  if (h > 0) return `${h}时 ${m}分`;
  return `${m}分钟`;
}

function barColor(pct: number): string {
  if (pct >= 88) return 'bg-rose-500';
  if (pct >= 70) return 'bg-amber-500';
  return 'bg-primary';
}

/**
 * Low-overhead read-only WebRTC live preview tile reusing the real GPU-accelerated
 * desktop pipeline (Windows DXGI ddagrab / macOS ScreenCaptureKit / Ubuntu Wayland PipeWire)
 * at 4fps, 0.25x scale (~480-540p) with QVBR idle_save. Zero flicker, <0.5% CPU, auto-pauses
 * when tab is hidden, and strictly read-only (`mode: 'view'`).
 */
const LivePreviewTile: React.FC<{
  device: DeviceItem;
  tabHidden: boolean;
  onStop: () => void;
  onOpenFull: () => void;
  onError?: (msg: string) => void;
}> = ({ device, tabHidden, onStop, onOpenFull, onError }) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const clientRef = useRef<RemoteRTCClient | null>(null);
  const [route, setRoute] = useState<ConnectionRoute>('connecting');
  const [usingVideo, setUsingVideo] = useState<boolean>(true);
  const [stats, setStats] = useState<VideoStats | null>(null);
  const [errMsg, setErrMsg] = useState<string>('');

  const previewPreset = useMemo(() => {
    const sc0 = device.screens?.[0];
    const nativeH = sc0?.height || 1080;
    const scale = Math.min(0.6, Math.max(0.22, Number((480 / nativeH).toFixed(3))));
    return {
      mode: 'auto' as const,
      codec: 'auto' as const,
      fps: 4,
      quality: 45,
      scale,
      display: 0,
      enabled: true,
      paused: false,
      idle_save: true,
      text_sharp: false,
    };
  }, [device.screens]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const ticket = await fetchApi<ConnectTicketResponse>(
          `/api/devices/${encodeURIComponent(device.id)}/connect`,
          {
            method: 'POST',
            body: JSON.stringify({ mode: 'view' }),
          }
        );
        if (cancelled) return;

        const client = new RemoteRTCClient(ticket, {
          onStateChange: (st) => {
            if (!cancelled) setRoute(st);
          },
          onControlOpen: () => {
            if (cancelled) return;
            client.updateVideoConfig({
              ...previewPreset,
              paused: document.hidden,
              enabled: !document.hidden,
            });
          },
          onVideoStream: (stream) => {
            if (cancelled) return;
            setUsingVideo(true);
            if (videoRef.current) {
              videoRef.current.srcObject = stream;
              videoRef.current.play().catch(() => {});
            }
          },
          onJpegFrame: (bitmap, w, h) => {
            if (cancelled) {
              bitmap.close();
              return;
            }
            setUsingVideo(false);
            const canvas = canvasRef.current;
            if (canvas) {
              if (canvas.width !== w || canvas.height !== h) {
                canvas.width = w;
                canvas.height = h;
              }
              canvas.getContext('2d')?.drawImage(bitmap, 0, 0, w, h);
            }
            bitmap.close();
          },
          onVideoStats: (s) => {
            if (!cancelled) setStats(s);
          },
          onError: (msg) => {
            if (!cancelled) {
              setErrMsg(msg);
              onError?.(msg);
            }
          },
        });
        clientRef.current = client;
        client.connect();
      } catch (e: any) {
        if (!cancelled) {
          const msg = e?.message || '建立实况预览流失败';
          setErrMsg(msg);
          onError?.(msg);
        }
      }
    })();

    return () => {
      cancelled = true;
      clientRef.current?.close();
      clientRef.current = null;
    };
  }, [device.id, previewPreset]);

  // Auto-pause video capture (0 Mbps) when tab is hidden
  useEffect(() => {
    const client = clientRef.current;
    if (!client) return;
    client.updateVideoConfig({
      ...previewPreset,
      paused: tabHidden,
      enabled: !tabHidden,
    });
  }, [tabHidden, previewPreset]);

  return (
    <div onClick={onOpenFull} className="relative w-full h-full bg-black cursor-pointer group">
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted
        className={`w-full h-full object-contain bg-black ${usingVideo ? 'block' : 'hidden'}`}
      />
      <canvas
        ref={canvasRef}
        className={`w-full h-full object-contain bg-black ${usingVideo ? 'hidden' : 'block'}`}
      />

      {route === 'connecting' && !errMsg && (
        <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/65 gap-2 text-xs text-slate-300">
          <div className="w-5 h-5 rounded-full border-2 border-foreground border-t-transparent animate-spin" />
          <span>正在建立低耗硬编实况流...</span>
        </div>
      )}

      {errMsg && (
        <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/80 px-4 text-center gap-2 text-xs text-rose-300">
          <span>{errMsg}</span>
        </div>
      )}

      {/* Live badge & Stop preview button */}
      <div className="absolute top-2 left-2 flex items-center gap-1.5">
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-950/85 border border-emerald-500/45 text-[10px] font-medium text-emerald-300 backdrop-blur">
          <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
          实况 · {route === 'lan' ? 'LAN' : route === 'p2p' ? 'P2P' : route === 'turn' ? 'Relay' : '连接中'}
        </span>
      </div>

      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onStop();
        }}
        className="absolute top-2 right-2 inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-slate-950/85 hover:bg-rose-600 border border-slate-700 hover:border-rose-500 text-[10px] text-slate-200 hover:text-white transition backdrop-blur"
        title="停止实况预览以释放远端编码资源"
      >
        <Square className="w-2.5 h-2.5 fill-current" />
        停止
      </button>

      <div className="absolute inset-0 pointer-events-none bg-black/0 group-hover:bg-black/25 transition flex items-center justify-center">
        <span className="opacity-0 group-hover:opacity-100 transition px-3 py-1.5 rounded-xl bg-secondary text-white text-xs font-medium inline-flex items-center gap-1.5 shadow-lg">
          <Monitor className="w-3.5 h-3.5" />
          进入全屏控制
        </span>
      </div>

      {stats && (
        <div className="absolute bottom-2 right-2 px-2 py-0.5 rounded bg-black/75 border border-slate-700/70 text-[10px] font-mono text-slate-300">
          {stats.fps}fps · {stats.throughputKBps}KB/s · {stats.engine}
        </div>
      )}
    </div>
  );
};

export const MonitorWallPanel: React.FC<Props> = ({
  devices,
  onRefreshDevices,
  onConnect,
  onShareDevice,
  onWakeDevice,
  onPowerAction,
  onToast,
}) => {
  const [selectedGroup, setSelectedGroup] = useState<string>('全部');
  // Default to 0 (zero-overhead telemetry mode): never hammer background capture while host is gaming/rendering
  const [refreshMs, setRefreshMs] = useState<number>(0);
  const [snapshots, setSnapshots] = useState<Record<string, SnapshotEntry>>({});
  const [livePreviewIds, setLivePreviewIds] = useState<string[]>([]);
  const [refreshingAll, setRefreshingAll] = useState<boolean>(false);
  const [openPowerMenuId, setOpenPowerMenuId] = useState<string | null>(null);
  const [wakingId, setWakingId] = useState<string | null>(null);
  const [tabHidden, setTabHidden] = useState<boolean>(() =>
    typeof document !== 'undefined' ? document.hidden : false
  );
  const inFlightRef = useRef<boolean>(false);

  const groups = useMemo(
    () => ['全部', ...Array.from(new Set(devices.map((d) => d.group_name || '默认分组')))],
    [devices]
  );

  const filteredDevices = useMemo(() => {
    const list = devices.filter(
      (d) => selectedGroup === '全部' || (d.group_name || '默认分组') === selectedGroup
    );
    return [...list].sort((a, b) => Number(b.online) - Number(a.online));
  }, [devices, selectedGroup]);

  // Preload image off-DOM before swapping to prevent any visual flash/flicker
  const commitDecodedSnapshot = useCallback(
    (deviceId: string, entry: SnapshotEntry) => {
      if (!entry.jpeg_b64) {
        setSnapshots((prev) => ({
          ...prev,
          [deviceId]: {
            ...entry,
            // Preserve previous frame if skipped due to busy host protection
            jpeg_b64: entry.skipped_busy ? prev[deviceId]?.jpeg_b64 : undefined,
            width: entry.skipped_busy ? prev[deviceId]?.width : entry.width,
            height: entry.skipped_busy ? prev[deviceId]?.height : entry.height,
          },
        }));
        return;
      }
      const dataUrl = entry.jpeg_b64.startsWith('data:')
        ? entry.jpeg_b64
        : `data:image/jpeg;base64,${entry.jpeg_b64}`;
      const preloader = new Image();
      preloader.onload = () => {
        setSnapshots((prev) => ({ ...prev, [deviceId]: entry }));
      };
      preloader.onerror = () => {
        setSnapshots((prev) => ({ ...prev, [deviceId]: entry }));
      };
      preloader.src = dataUrl;
    },
    []
  );

  const fetchSnapshotOne = useCallback(
    async (device: DeviceItem, force = false) => {
      if (!device.online) return;
      setSnapshots((prev) => ({
        ...prev,
        [device.id]: {
          ...(prev[device.id] || { ok: false, has_display: device.has_display, ts: 0 }),
          loading: true,
        },
      }));
      try {
        const qs = force ? '?force=1' : '';
        const res = await fetchApi<{
          ok: boolean;
          has_display: boolean;
          width?: number;
          height?: number;
          jpeg_b64?: string;
          hardware?: HardwareInfo | null;
          cached?: boolean;
          skipped_busy?: boolean;
          prefer_live_stream?: boolean;
          busy_reason?: string;
          method?: string;
          ts?: number;
        }>(`/api/fleet/snapshot/${encodeURIComponent(device.id)}${qs}`);
        commitDecodedSnapshot(device.id, {
          ok: Boolean(res.ok),
          has_display: Boolean(res.has_display),
          width: res.width,
          height: res.height,
          jpeg_b64: res.jpeg_b64,
          hardware: res.hardware ?? device.hardware ?? null,
          cached: Boolean(res.cached),
          skipped_busy: Boolean(res.skipped_busy),
          prefer_live_stream: Boolean(res.prefer_live_stream),
          busy_reason: res.busy_reason,
          method: res.method,
          ts: res.ts || Date.now(),
          loading: false,
        });
      } catch (err: any) {
        setSnapshots((prev) => ({
          ...prev,
          [device.id]: {
            ...(prev[device.id] || { ok: false, has_display: device.has_display, ts: Date.now() }),
            loading: false,
            error: err?.message || '抓取快照失败',
          },
        }));
      }
    },
    [commitDecodedSnapshot]
  );

  const refreshVisibleSnapshots = useCallback(
    async (force = false) => {
      if (inFlightRef.current) return;
      // Skip devices already streaming live WebRTC preview (no duplicate capture!)
      const targets = filteredDevices.filter(
        (d) => d.online && !livePreviewIds.includes(d.id)
      );
      if (targets.length === 0) return;
      inFlightRef.current = true;
      setRefreshingAll(true);
      try {
        await Promise.allSettled(targets.map((d) => fetchSnapshotOne(d, force)));
      } finally {
        inFlightRef.current = false;
        setRefreshingAll(false);
      }
    },
    [filteredDevices, fetchSnapshotOne, livePreviewIds]
  );

  const toggleLivePreview = (device: DeviceItem) => {
    setLivePreviewIds((prev) => {
      if (prev.includes(device.id)) {
        return prev.filter((id) => id !== device.id);
      }
      if (prev.length >= MAX_CONCURRENT_LIVE_PREVIEWS) {
        const dropped = prev[0];
        const droppedDev = devices.find((d) => d.id === dropped);
        onToast?.(
          `为保护性能与 GPU 并发编码，最多同时预览 ${MAX_CONCURRENT_LIVE_PREVIEWS} 路（已自动停止「${droppedDev?.name || dropped}」）`
        );
        return [...prev.slice(1), device.id];
      }
      return [...prev, device.id];
    });
  };

  // Stop live preview if device goes offline
  useEffect(() => {
    const onlineSet = new Set(devices.filter((d) => d.online).map((d) => d.id));
    setLivePreviewIds((prev) => prev.filter((id) => onlineSet.has(id)));
  }, [devices]);

  useEffect(() => {
    const onVis = () => setTabHidden(document.hidden);
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  useEffect(() => {
    if (!openPowerMenuId) return;
    const onDocClick = () => setOpenPowerMenuId(null);
    window.addEventListener('click', onDocClick);
    return () => window.removeEventListener('click', onDocClick);
  }, [openPowerMenuId]);

  // Periodic snapshot timer ONLY when user explicitly selects 15s / 30s / 60s
  useEffect(() => {
    if (refreshMs <= 0 || tabHidden) return;
    refreshVisibleSnapshots(false);
    const timer = window.setInterval(() => {
      if (!document.hidden) {
        refreshVisibleSnapshots(false);
      }
    }, refreshMs);
    return () => window.clearInterval(timer);
  }, [refreshMs, tabHidden, refreshVisibleSnapshots]);

  const handleWake = async (d: DeviceItem) => {
    setWakingId(d.id);
    try {
      await onWakeDevice(d);
    } finally {
      setWakingId(null);
    }
  };

  const handlePowerClick = async (
    d: DeviceItem,
    action: 'lock' | 'sleep' | 'reboot' | 'shutdown',
    label: string
  ) => {
    setOpenPowerMenuId(null);
    const confirmText =
      action === 'shutdown' || action === 'reboot'
        ? `高危操作确认：确定要对设备「${d.name}」执行【${label}】吗？未保存的工作可能丢失。`
        : `确定要对设备「${d.name}」执行【${label}】吗？`;
    if (!window.confirm(confirmText)) return;
    await onPowerAction(d, action);
  };

  const onlineCount = filteredDevices.filter((d) => d.online).length;

  return (
    <div className="space-y-5">
      {/* Toolbar */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-white flex items-center gap-2">
            <LayoutGrid className="w-4 h-4 text-foreground/90" />
            多设备实时监控墙
            <span className="px-2 py-0.5 rounded-full text-[11px] bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 font-normal">
              在线 {onlineCount} / {filteredDevices.length}
            </span>
            {livePreviewIds.length > 0 && (
              <span className="px-2 py-0.5 rounded-full text-[11px] bg-secondary text-foreground/90 border border-border font-normal">
                实况预览 {livePreviewIds.length}/{MAX_CONCURRENT_LIVE_PREVIEWS}
              </span>
            )}
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">
            默认 0 抓图开销（仅硬件遥测）；按需点击卡片「实况流」复用硬件桌面编码（零闪烁），高负载（CPU≥85%/GPU≥80%）自动避让快照
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center gap-1 rounded-xl bg-slate-900 p-1 border border-slate-800 text-xs">
            <span className="px-2 text-[11px] text-slate-400 inline-flex items-center gap-1">
              <Clock className="w-3 h-3" />
              后台快照
            </span>
            {INTERVAL_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                onClick={() => setRefreshMs(opt.value)}
                className={`px-2.5 py-1 rounded-lg text-[11px] font-medium transition ${
                  refreshMs === opt.value
                    ? 'bg-primary text-primary-foreground'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <button
            onClick={() => {
              onRefreshDevices();
              refreshVisibleSnapshots(false);
            }}
            disabled={refreshingAll}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-slate-700 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium transition"
            title="使用无闪烁 DXGI 抓拍在线桌面（高负载设备会自动避让）"
          >
            <Camera className={`w-3.5 h-3.5 ${refreshingAll ? 'animate-pulse text-foreground/90' : ''}`} />
            抓拍全部
          </button>
        </div>
      </div>

      {/* Group pills */}
      {groups.length > 2 && (
        <div className="flex flex-wrap gap-1.5">
          {groups.map((g) => (
            <button
              key={g}
              onClick={() => setSelectedGroup(g)}
              className={`px-3 py-1 rounded-full text-xs font-medium transition ${
                selectedGroup === g
                  ? 'bg-secondary text-foreground/90 border border-border'
                  : 'bg-slate-800/50 text-slate-400 border border-slate-800 hover:text-slate-200'
              }`}
            >
              {g}
            </button>
          ))}
        </div>
      )}

      {/* Grid */}
      {filteredDevices.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-700/80 bg-slate-900/40 p-12 text-center text-xs text-slate-400">
          当前分组暂无设备
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
          {filteredDevices.map((d) => {
            const snap = snapshots[d.id];
            const isLive = livePreviewIds.includes(d.id);
            const hw = snap?.hardware || d.hardware || null;
            const cpuPct = Math.min(100, Math.max(0, Math.round(hw?.cpu_usage_pct || 0)));
            const memPct =
              hw && hw.mem_total_mb > 0
                ? Math.min(100, Math.round((hw.mem_used_mb / hw.mem_total_mb) * 100))
                : 0;
            const diskPct =
              hw && hw.disk_total_gb > 0
                ? Math.min(100, Math.round((hw.disk_used_gb / hw.disk_total_gb) * 100))
                : 0;
            const gpu0 = hw?.gpus && hw.gpus.length > 0 ? hw.gpus[0] : null;
            const gpuPct =
              gpu0 && typeof gpu0.util_pct === 'number'
                ? Math.min(100, Math.max(0, Math.round(gpu0.util_pct)))
                : null;

            const imgSrc = snap?.jpeg_b64
              ? snap.jpeg_b64.startsWith('data:')
                ? snap.jpeg_b64
                : `data:image/jpeg;base64,${snap.jpeg_b64}`
              : '';

            const hasMac = Boolean(d.mac_addresses && d.mac_addresses.length > 0);

            return (
              <div
                key={d.id}
                className={`rounded-2xl border flex flex-col overflow-hidden transition ${
                  d.online
                    ? isLive
                      ? 'border-border bg-secondary/95 shadow-[0_0_24px_rgba(14,165,233,0.12)]'
                      : 'border-slate-700/80 bg-secondary/95 hover:border-foreground/30'
                    : 'border-slate-800/80 bg-card/75 opacity-85'
                }`}
              >
                {/* Card Header */}
                <div className="px-3.5 py-2.5 border-b border-slate-800/90 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span
                      className={`w-2 h-2 rounded-full shrink-0 ${
                        d.online ? 'bg-emerald-400 shadow-[0_0_8px_#34d399]' : 'bg-slate-600'
                      }`}
                    />
                    <span className="font-semibold text-xs text-white truncate">{d.name}</span>
                    {d.online && d.same_lan_hint && (
                      <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/30 text-[10px] text-emerald-300 shrink-0">
                        <Zap className="w-2.5 h-2.5" />
                        LAN
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1 shrink-0 text-[10px] text-slate-400">
                    <span className="font-mono uppercase">{d.os}</span>
                    {d.agent_version && <span className="font-mono text-slate-500">v{d.agent_version}</span>}
                    {d.online && d.has_display && (
                      <>
                        <button
                          onClick={() => toggleLivePreview(d)}
                          className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border text-[10px] font-medium transition ${
                            isLive
                              ? 'bg-rose-500/20 border-rose-500/40 text-rose-300 hover:bg-rose-500/30'
                              : 'bg-secondary border-border text-foreground/90 hover:bg-accent'
                          }`}
                          title={
                            isLive
                              ? '停止低耗实况流'
                              : '开启低帧率硬件编码实况预览（复用桌面模式，零闪烁）'
                          }
                        >
                          {isLive ? <Square className="w-2.5 h-2.5 fill-current" /> : <Play className="w-2.5 h-2.5 fill-current" />}
                          {isLive ? '停止' : '实况'}
                        </button>
                        {!isLive && (
                          <button
                            onClick={() => fetchSnapshotOne(d, true)}
                            disabled={snap?.loading}
                            className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-foreground/90 transition"
                            title="无闪烁单帧抓拍（DXGI）"
                          >
                            <Camera className={`w-3 h-3 ${snap?.loading ? 'animate-pulse text-foreground/90' : ''}`} />
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>

                {/* Live Video Stream / Zero-Flicker Snapshot / Telemetry Area */}
                <div className="relative aspect-video bg-background flex items-center justify-center overflow-hidden">
                  {!d.online ? (
                    <div className="flex flex-col items-center justify-center gap-2 text-slate-500 px-4 text-center">
                      <WifiOff className="w-7 h-7 text-slate-600" />
                      <div className="text-xs font-medium text-slate-400">设备离线</div>
                      {hasMac && (
                        <div className="text-[10px] font-mono text-slate-500">
                          MAC: {d.mac_addresses![0]}
                        </div>
                      )}
                    </div>
                  ) : d.has_display && isLive ? (
                    <LivePreviewTile
                      device={d}
                      tabHidden={tabHidden}
                      onStop={() => toggleLivePreview(d)}
                      onOpenFull={() => onConnect(d, 'full')}
                      onError={(msg) => onToast?.(`${d.name}: ${msg}`)}
                    />
                  ) : d.has_display && imgSrc ? (
                    <div
                      onClick={() => onConnect(d, 'full')}
                      className="relative w-full h-full cursor-pointer group"
                    >
                      <img
                        src={imgSrc}
                        alt={d.name}
                        className="w-full h-full object-contain bg-black"
                      />
                      <div className="absolute inset-0 bg-black/0 group-hover:bg-black/35 transition flex items-center justify-center">
                        <span className="opacity-0 group-hover:opacity-100 transition px-3 py-1.5 rounded-xl bg-secondary text-white text-xs font-medium inline-flex items-center gap-1.5 shadow-lg">
                          <Monitor className="w-3.5 h-3.5" />
                          进入远程桌面
                        </span>
                      </div>
                      {snap?.skipped_busy && (
                        <div className="absolute top-2 left-2 inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-950/85 border border-amber-500/45 text-[10px] text-amber-200">
                          <ShieldCheck className="w-3 h-3" />
                          {snap.busy_reason || '高负载保护中'}
                        </div>
                      )}
                      <div className="absolute bottom-2 right-2 px-2 py-0.5 rounded bg-black/70 border border-slate-700/70 text-[10px] font-mono text-slate-300">
                        {snap?.method === 'dxgi-ddagrab' ? 'DXGI · ' : ''}
                        {snap?.width && snap?.height ? `${snap.width}×${snap.height} · ` : ''}
                        {snap?.ts ? new Date(snap.ts).toLocaleTimeString() : ''}
                      </div>
                    </div>
                  ) : d.has_display ? (
                    /* Zero-overhead idle desktop card: invites Live Stream or on-demand DXGI snapshot */
                    <div className="w-full h-full p-4 bg-gradient-to-br from-card via-background to-background flex flex-col items-center justify-center gap-2.5 text-center">
                      {snap?.skipped_busy ? (
                        <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-amber-500/15 border border-amber-500/35 text-[11px] text-amber-200">
                          <ShieldCheck className="w-3.5 h-3.5" />
                          {snap.busy_reason || '高负载保护中，已跳过后台抓图'}
                        </div>
                      ) : snap?.prefer_live_stream ? (
                        <div className="text-[11px] text-foreground/90 px-3">
                          {snap.busy_reason || 'Wayland 桌面请直接开启低耗实况流'}
                        </div>
                      ) : snap?.error ? (
                        <div className="text-[11px] text-rose-300 px-3">{snap.error}</div>
                      ) : (
                        <div className="text-[11px] text-slate-400">
                          零开销待机（不干扰远端游戏/渲染性能）
                        </div>
                      )}

                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => toggleLivePreview(d)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-primary hover:bg-primary/90 text-primary-foreground text-xs font-medium transition shadow"
                        >
                          <Play className="w-3.5 h-3.5 fill-current" />
                          开启实况流 (零闪烁)
                        </button>
                        {!snap?.prefer_live_stream && (
                          <button
                            type="button"
                            disabled={snap?.loading}
                            onClick={() => fetchSnapshotOne(d, true)}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs transition"
                          >
                            <Camera className={`w-3.5 h-3.5 ${snap?.loading ? 'animate-pulse text-foreground/90' : ''}`} />
                            拍一张
                          </button>
                        )}
                      </div>
                    </div>
                  ) : (
                    /* Headless Linux / NAS Server Telemetry Graphic */
                    <div
                      onClick={() => onConnect(d, 'terminal')}
                      className="w-full h-full p-4 bg-gradient-to-br from-card via-background to-background flex flex-col justify-between cursor-pointer"
                    >
                      <div className="flex items-center justify-between">
                        <div className="inline-flex items-center gap-2 text-foreground/90">
                          <div className="w-8 h-8 rounded-xl bg-secondary border border-border flex items-center justify-center">
                            <Server className="w-4 h-4" />
                          </div>
                          <div>
                            <div className="text-xs font-semibold text-slate-100">无头服务器节点</div>
                            <div className="text-[10px] font-mono text-slate-400 truncate max-w-[160px]">
                              {d.ip_local || d.hostname}
                            </div>
                          </div>
                        </div>
                        <span className="px-2 py-0.5 rounded-full bg-secondary border border-border text-[10px] text-foreground/90 font-mono">
                          运行 {formatUptime(hw?.uptime_sec)}
                        </span>
                      </div>

                      <div className="grid grid-cols-3 gap-2 text-center">
                        <div className="rounded-xl border border-slate-800 bg-slate-950/60 py-2 px-1">
                          <div className="text-[10px] text-slate-400">CPU</div>
                          <div className="text-sm font-mono font-bold text-foreground/90 mt-0.5">
                            {hw ? `${cpuPct}%` : '-'}
                          </div>
                        </div>
                        <div className="rounded-xl border border-slate-800 bg-slate-950/60 py-2 px-1">
                          <div className="text-[10px] text-slate-400">内存</div>
                          <div className="text-sm font-mono font-bold text-emerald-300 mt-0.5">
                            {hw && hw.mem_total_mb > 0 ? `${memPct}%` : '-'}
                          </div>
                        </div>
                        <div className="rounded-xl border border-slate-800 bg-slate-950/60 py-2 px-1">
                          <div className="text-[10px] text-slate-400">磁盘</div>
                          <div className="text-sm font-mono font-bold text-foreground/90 mt-0.5">
                            {hw && hw.disk_total_gb > 0 ? `${diskPct}%` : '-'}
                          </div>
                        </div>
                      </div>

                      <div className="text-[10px] font-mono text-slate-400 truncate">
                        {hw?.cpu_model || `${d.cpu_cores || '-'} 核心 · ${d.arch}`}
                      </div>
                    </div>
                  )}
                </div>

                {/* Live Telemetry Progress Bars */}
                <div className="px-3.5 py-3 space-y-2 text-[11px] bg-card">
                  {hw ? (
                    <>
                      <div className="space-y-1">
                        <div className="flex items-center justify-between text-slate-300">
                          <span className="inline-flex items-center gap-1 text-slate-400">
                            <Cpu className="w-3 h-3 text-foreground/90" />
                            CPU
                          </span>
                          <span className="font-mono">{cpuPct}%</span>
                        </div>
                        <div className="h-1.5 rounded-full bg-slate-800 overflow-hidden">
                          <div
                            className={`h-full rounded-full transition-all ${barColor(cpuPct)}`}
                            style={{ width: `${cpuPct}%` }}
                          />
                        </div>
                      </div>

                      <div className="grid grid-cols-2 gap-2.5">
                        <div className="space-y-1">
                          <div className="flex items-center justify-between text-slate-300">
                            <span className="inline-flex items-center gap-1 text-slate-400">
                              <MemoryStick className="w-3 h-3 text-emerald-400" />
                              RAM
                            </span>
                            <span className="font-mono text-[10px]">
                              {hw.mem_total_mb > 0
                                ? `${(hw.mem_used_mb / 1024).toFixed(1)}/${Math.round(hw.mem_total_mb / 1024)}G`
                                : '-'}
                            </span>
                          </div>
                          <div className="h-1.5 rounded-full bg-slate-800 overflow-hidden">
                            <div
                              className={`h-full rounded-full transition-all ${barColor(memPct)}`}
                              style={{ width: `${memPct}%` }}
                            />
                          </div>
                        </div>

                        <div className="space-y-1">
                          <div className="flex items-center justify-between text-slate-300">
                            <span className="inline-flex items-center gap-1 text-slate-400">
                              <HardDrive className="w-3 h-3 text-foreground/90" />
                              磁盘
                            </span>
                            <span className="font-mono text-[10px]">
                              {hw.disk_total_gb > 0
                                ? `${Math.round(hw.disk_used_gb)}/${Math.round(hw.disk_total_gb)}G`
                                : '-'}
                            </span>
                          </div>
                          <div className="h-1.5 rounded-full bg-slate-800 overflow-hidden">
                            <div
                              className={`h-full rounded-full transition-all ${barColor(diskPct)}`}
                              style={{ width: `${diskPct}%` }}
                            />
                          </div>
                        </div>
                      </div>

                      {gpu0 && (
                        <div className="space-y-1">
                          <div className="flex items-center justify-between text-slate-300 gap-2">
                            <span className="text-slate-400 truncate">GPU · {gpu0.name}</span>
                            <span className="font-mono shrink-0">
                              {gpuPct !== null ? `${gpuPct}%` : gpu0.vram_mb ? `${Math.round(gpu0.vram_mb / 1024)}G` : ''}
                            </span>
                          </div>
                          {gpuPct !== null && (
                            <div className="h-1.5 rounded-full bg-slate-800 overflow-hidden">
                              <div
                                className="h-full rounded-full bg-primary transition-all"
                                style={{ width: `${gpuPct}%` }}
                              />
                            </div>
                          )}
                        </div>
                      )}
                    </>
                  ) : (
                    <div className="py-2 text-center text-slate-500">
                      {d.online ? '等待遥测数据上报...' : '设备离线，暂无实时硬件遥测'}
                    </div>
                  )}
                </div>

                {/* Quick Action Strip */}
                <div className="px-3.5 py-2.5 border-t border-slate-800/90 bg-card flex items-center justify-between gap-1.5 text-xs">
                  {d.online ? (
                    <>
                      <div className="flex items-center gap-1.5">
                        {d.has_display && (
                          <button
                            onClick={() => onConnect(d, 'full')}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-primary hover:bg-primary/90 text-primary-foreground text-[11px] font-medium transition"
                          >
                            <Monitor className="w-3 h-3" />
                            桌面
                          </button>
                        )}
                        <button
                          onClick={() => onConnect(d, 'terminal')}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-[11px] font-medium transition"
                        >
                          <Terminal className="w-3 h-3" />
                          终端
                        </button>
                      </div>

                      <div className="flex items-center gap-1 relative">
                        <button
                          onClick={() => onShareDevice(d)}
                          className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg bg-secondary hover:bg-accent border border-border text-foreground/90 text-[11px] transition"
                          title="生成临时访客分享链接"
                        >
                          <Share2 className="w-3 h-3" />
                          分享
                        </button>

                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            setOpenPowerMenuId((cur) => (cur === d.id ? null : d.id));
                          }}
                          className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-300 hover:text-amber-300 transition"
                          title="远程电源控制（锁屏/休眠/重启/关机）"
                        >
                          <Power className="w-3.5 h-3.5" />
                        </button>

                        {openPowerMenuId === d.id && (
                          <div
                            onClick={(e) => e.stopPropagation()}
                            className="absolute right-0 bottom-9 z-30 w-32 rounded-xl border border-slate-700 bg-secondary p-1.5 shadow-2xl space-y-0.5"
                          >
                            {POWER_ACTIONS.map((pa) => {
                              const Icon = pa.icon;
                              return (
                                <button
                                  key={pa.id}
                                  onClick={() => handlePowerClick(d, pa.id, pa.label)}
                                  className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-[11px] text-left transition ${
                                    pa.danger
                                      ? 'text-rose-300 hover:bg-rose-500/15'
                                      : 'text-slate-200 hover:bg-slate-800'
                                  }`}
                                >
                                  <Icon className="w-3.5 h-3.5" />
                                  {pa.label}
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    </>
                  ) : (
                    <div className="w-full flex items-center justify-between gap-2">
                      <span className="text-[11px] text-slate-500 truncate">
                        {hasMac ? `MAC ${d.mac_addresses![0]}` : '未上报网卡 MAC'}
                      </span>
                      <button
                        disabled={wakingId === d.id || !hasMac}
                        onClick={() => handleWake(d)}
                        className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 disabled:opacity-40 border border-amber-500/40 text-amber-300 text-[11px] font-semibold transition shrink-0"
                        title={hasMac ? '通过同局域网在线节点发送 Wake-on-LAN 魔术包唤醒' : '设备尚未上报 MAC 地址，无法自动唤醒'}
                      >
                        {wakingId === d.id ? (
                          <RefreshCw className="w-3 h-3 animate-spin" />
                        ) : (
                          <Zap className="w-3 h-3" />
                        )}
                        WoL 一键唤醒
                      </button>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
