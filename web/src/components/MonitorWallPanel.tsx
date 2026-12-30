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
} from 'lucide-react';
import { fetchApi } from '../api';
import { DeviceItem, HardwareInfo } from '../types';

interface SnapshotEntry {
  ok: boolean;
  has_display: boolean;
  width?: number;
  height?: number;
  jpeg_b64?: string;
  hardware?: HardwareInfo | null;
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

const INTERVAL_OPTIONS = [
  { label: '手动', value: 0 },
  { label: '5s', value: 5000 },
  { label: '10s', value: 10000 },
  { label: '30s', value: 30000 },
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
  return 'bg-sky-500';
}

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
  const [refreshMs, setRefreshMs] = useState<number>(10000);
  const [snapshots, setSnapshots] = useState<Record<string, SnapshotEntry>>({});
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
    // Online devices first
    return [...list].sort((a, b) => Number(b.online) - Number(a.online));
  }, [devices, selectedGroup]);

  const fetchSnapshotOne = useCallback(async (device: DeviceItem) => {
    if (!device.online) return;
    setSnapshots((prev) => ({
      ...prev,
      [device.id]: {
        ...(prev[device.id] || { ok: false, has_display: device.has_display, ts: 0 }),
        loading: true,
      },
    }));
    try {
      const res = await fetchApi<{
        ok: boolean;
        has_display: boolean;
        width?: number;
        height?: number;
        jpeg_b64?: string;
        hardware?: HardwareInfo | null;
        ts?: number;
      }>(`/api/fleet/snapshot/${encodeURIComponent(device.id)}`);
      setSnapshots((prev) => ({
        ...prev,
        [device.id]: {
          ok: Boolean(res.ok),
          has_display: Boolean(res.has_display),
          width: res.width,
          height: res.height,
          jpeg_b64: res.jpeg_b64,
          hardware: res.hardware ?? prev[device.id]?.hardware ?? device.hardware ?? null,
          ts: res.ts || Date.now(),
          loading: false,
        },
      }));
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
  }, []);

  const refreshVisibleSnapshots = useCallback(async () => {
    if (inFlightRef.current) return;
    const targets = filteredDevices.filter((d) => d.online);
    if (targets.length === 0) return;
    inFlightRef.current = true;
    setRefreshingAll(true);
    try {
      await Promise.allSettled(targets.map((d) => fetchSnapshotOne(d)));
    } finally {
      inFlightRef.current = false;
      setRefreshingAll(false);
    }
  }, [filteredDevices, fetchSnapshotOne]);

  // Track document visibility so auto-refresh pauses cleanly when tab is hidden
  useEffect(() => {
    const onVis = () => setTabHidden(document.hidden);
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  // Close power dropdown on outside click
  useEffect(() => {
    if (!openPowerMenuId) return;
    const onDocClick = () => setOpenPowerMenuId(null);
    window.addEventListener('click', onDocClick);
    return () => window.removeEventListener('click', onDocClick);
  }, [openPowerMenuId]);

  // Initial fetch on mount / group change
  useEffect(() => {
    if (!tabHidden) {
      refreshVisibleSnapshots();
    }
  }, [selectedGroup, tabHidden]);

  // Periodic auto-refresh timer
  useEffect(() => {
    if (refreshMs <= 0 || tabHidden) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) {
        refreshVisibleSnapshots();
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
            <LayoutGrid className="w-4 h-4 text-sky-400" />
            多设备实时监控墙
            <span className="px-2 py-0.5 rounded-full text-[11px] bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 font-normal">
              在线 {onlineCount} / {filteredDevices.length}
            </span>
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">
            实时桌面缩略图与硬件遥测总览，切至后台标签页自动暂停拉流以节省带宽
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center gap-1 rounded-xl bg-slate-900 p-1 border border-slate-800 text-xs">
            <span className="px-2 text-[11px] text-slate-400 inline-flex items-center gap-1">
              <Clock className="w-3 h-3" />
              刷新
            </span>
            {INTERVAL_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                onClick={() => setRefreshMs(opt.value)}
                className={`px-2.5 py-1 rounded-lg text-[11px] font-medium transition ${
                  refreshMs === opt.value
                    ? 'bg-sky-600 text-white'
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
              refreshVisibleSnapshots();
            }}
            disabled={refreshingAll}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-slate-700 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium transition"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshingAll ? 'animate-spin' : ''}`} />
            刷新全部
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
                  ? 'bg-sky-500/20 text-sky-300 border border-sky-500/40'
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
                    ? 'border-slate-700/80 bg-[#111929]/95 hover:border-sky-500/45'
                    : 'border-slate-800/80 bg-[#0c1220]/75 opacity-85'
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
                  <div className="flex items-center gap-1.5 shrink-0 text-[10px] text-slate-400">
                    <span className="font-mono uppercase">{d.os}</span>
                    {d.agent_version && <span className="font-mono text-slate-500">v{d.agent_version}</span>}
                    {d.online && (
                      <button
                        onClick={() => fetchSnapshotOne(d)}
                        disabled={snap?.loading}
                        className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-sky-300 transition"
                        title="单独刷新此设备缩略图"
                      >
                        <RefreshCw className={`w-3 h-3 ${snap?.loading ? 'animate-spin' : ''}`} />
                      </button>
                    )}
                  </div>
                </div>

                {/* Live Thumbnail / Headless Telemetry Area */}
                <div
                  onClick={() => {
                    if (d.online) onConnect(d, d.has_display ? 'full' : 'terminal');
                  }}
                  className={`relative aspect-video bg-[#070b13] flex items-center justify-center overflow-hidden ${
                    d.online ? 'cursor-pointer group' : ''
                  }`}
                >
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
                  ) : d.has_display && imgSrc ? (
                    <>
                      <img
                        src={imgSrc}
                        alt={d.name}
                        className="w-full h-full object-contain bg-black"
                      />
                      <div className="absolute inset-0 bg-black/0 group-hover:bg-black/35 transition flex items-center justify-center">
                        <span className="opacity-0 group-hover:opacity-100 transition px-3 py-1.5 rounded-xl bg-sky-600/95 text-white text-xs font-medium inline-flex items-center gap-1.5 shadow-lg">
                          <Monitor className="w-3.5 h-3.5" />
                          进入远程桌面
                        </span>
                      </div>
                      <div className="absolute bottom-2 right-2 px-2 py-0.5 rounded bg-black/70 border border-slate-700/70 text-[10px] font-mono text-slate-300">
                        {snap?.width && snap?.height ? `${snap.width}×${snap.height} · ` : ''}
                        {snap?.ts ? new Date(snap.ts).toLocaleTimeString() : ''}
                      </div>
                    </>
                  ) : d.has_display && !imgSrc ? (
                    <div className="flex flex-col items-center justify-center gap-2 text-slate-500 text-xs">
                      {snap?.loading ? (
                        <>
                          <div className="w-5 h-5 rounded-full border-2 border-sky-500 border-t-transparent animate-spin" />
                          <span>正在拉取实时画面...</span>
                        </>
                      ) : (
                        <>
                          <Monitor className="w-7 h-7 text-slate-600" />
                          <span>{snap?.error || '暂无画面快照，点击刷新或直接连接'}</span>
                        </>
                      )}
                    </div>
                  ) : (
                    /* Headless Linux / NAS Server Telemetry Graphic */
                    <div className="w-full h-full p-4 bg-gradient-to-br from-[#0b1324] via-[#0d1729] to-[#0a101d] flex flex-col justify-between">
                      <div className="flex items-center justify-between">
                        <div className="inline-flex items-center gap-2 text-indigo-300">
                          <div className="w-8 h-8 rounded-xl bg-indigo-500/15 border border-indigo-500/30 flex items-center justify-center">
                            <Server className="w-4 h-4" />
                          </div>
                          <div>
                            <div className="text-xs font-semibold text-slate-100">无头服务器节点</div>
                            <div className="text-[10px] font-mono text-slate-400 truncate max-w-[160px]">
                              {d.ip_local || d.hostname}
                            </div>
                          </div>
                        </div>
                        <span className="px-2 py-0.5 rounded-full bg-indigo-500/15 border border-indigo-500/30 text-[10px] text-indigo-300 font-mono">
                          运行 {formatUptime(hw?.uptime_sec)}
                        </span>
                      </div>

                      <div className="grid grid-cols-3 gap-2 text-center">
                        <div className="rounded-xl border border-slate-800 bg-slate-950/60 py-2 px-1">
                          <div className="text-[10px] text-slate-400">CPU</div>
                          <div className="text-sm font-mono font-bold text-sky-300 mt-0.5">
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
                          <div className="text-sm font-mono font-bold text-violet-300 mt-0.5">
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
                <div className="px-3.5 py-3 space-y-2 text-[11px] bg-[#0e1524]">
                  {hw ? (
                    <>
                      <div className="space-y-1">
                        <div className="flex items-center justify-between text-slate-300">
                          <span className="inline-flex items-center gap-1 text-slate-400">
                            <Cpu className="w-3 h-3 text-sky-400" />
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
                              <HardDrive className="w-3 h-3 text-violet-400" />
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
                                className="h-full rounded-full bg-indigo-500 transition-all"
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
                <div className="px-3.5 py-2.5 border-t border-slate-800/90 bg-[#0b111e] flex items-center justify-between gap-1.5 text-xs">
                  {d.online ? (
                    <>
                      <div className="flex items-center gap-1.5">
                        {d.has_display && (
                          <button
                            onClick={() => onConnect(d, 'full')}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-[11px] font-medium transition"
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
                          className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg bg-indigo-500/15 hover:bg-indigo-500/25 border border-indigo-500/35 text-indigo-300 text-[11px] transition"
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
                            className="absolute right-0 bottom-9 z-30 w-32 rounded-xl border border-slate-700 bg-[#111929] p-1.5 shadow-2xl space-y-0.5"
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
