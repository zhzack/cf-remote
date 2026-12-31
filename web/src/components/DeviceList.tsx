import React, { useEffect, useRef, useState } from 'react';
import {
  Monitor,
  Terminal,
  Cpu,
  Server,
  Trash2,
  Edit3,
  Plus,
  RefreshCw,
  Wifi,
  WifiOff,
  Check,
  X,
  Search,
  Lock,
  Globe,
  Zap,
  Copy,
  ExternalLink,
  ArrowUpCircle,
  Info,
  Keyboard,
  Share2,
  Power,
  Moon,
  RotateCcw,
  PowerOff,
} from 'lucide-react';
import { DeviceItem, HardwareInfo } from '../types';
import { DeviceDetailModal } from './DeviceDetailModal';

interface Props {
  devices: DeviceItem[];
  latestVersion?: string;
  relayOk: boolean;
  activeRelayName: string;
  isFallbackDO: boolean;
  loading: boolean;
  onRefresh: () => void;
  onAddDevice: () => void;
  onConnect: (device: DeviceItem, mode: 'full' | 'terminal' | 'ssh') => void;
  onConnectKVM: (device: DeviceItem) => void;
  onConnectVNC: (device: DeviceItem, port?: number) => void;
  onConnectWebRDP: (device: DeviceItem, port?: number) => void;
  onConnectRDP: (device: DeviceItem, port?: number) => void;
  onPushUpdate: (deviceId?: string) => Promise<void>;
  onOpenServices: (deviceId: string) => void;
  onUpdateDevice: (
    id: string,
    patch: { name?: string; slug?: string; group_name?: string; remark?: string; ssh_port?: number }
  ) => Promise<void>;
  onDeleteDevice: (id: string) => Promise<void>;
  onWakeDevice?: (device: DeviceItem) => void | Promise<void>;
  onShareDevice?: (device: DeviceItem) => void;
  onPowerAction?: (device: DeviceItem, action: 'lock' | 'sleep' | 'reboot' | 'shutdown') => void | Promise<void>;
  onToast?: (msg: string) => void;
}

function formatTimeAgo(ts: number): string {
  if (!ts) return '从未上线';
  const diff = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diff < 60) return `${diff} 秒前`;
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  return `${Math.floor(diff / 86400)} 天前`;
}

function osLabel(os: string): string {
  switch ((os || '').toLowerCase()) {
    case 'windows':
      return 'Windows';
    case 'darwin':
      return 'macOS';
    case 'linux':
      return 'Linux';
    default:
      return os || '未知系统';
  }
}

function isOlderVersion(cur: string, latest: string): boolean {
  if (!cur || !latest) return false;
  const a = cur.replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const b = latest.replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const va = a[i] || 0;
    const vb = b[i] || 0;
    if (va < vb) return true;
    if (va > vb) return false;
  }
  return false;
}

function shortGpuName(raw: string): string {
  return (raw || '')
    .replace(/^NVIDIA\s+GeForce\s+/i, '')
    .replace(/^NVIDIA\s+/i, '')
    .replace(/^AMD\s+Radeon(?:\(TM\))?\s+/i, 'Radeon ')
    .replace(/^Intel(?:\(R\))?\s+/i, 'Intel ')
    .trim();
}

function formatMiniHardware(hw: HardwareInfo): string {
  const parts: string[] = [];
  if (typeof hw.cpu_usage_pct === 'number' && Number.isFinite(hw.cpu_usage_pct)) {
    parts.push(`CPU ${Math.round(hw.cpu_usage_pct)}%`);
  }
  if (hw.mem_total_mb > 0) {
    const usedG = (hw.mem_used_mb / 1024).toFixed(1);
    const totalGNum = hw.mem_total_mb / 1024;
    const totalG = totalGNum >= 10 ? String(Math.round(totalGNum)) : totalGNum.toFixed(1);
    parts.push(`RAM ${usedG}/${totalG}G`);
  }
  if (hw.gpus && hw.gpus.length > 0 && hw.gpus[0]?.name) {
    parts.push(shortGpuName(hw.gpus[0].name));
  } else if (hw.cpu_model) {
    const m = hw.cpu_model.match(/Apple\s+M\d[\w\s]*/i);
    if (m) parts.push(m[0].trim());
  }
  return parts.join(' · ');
}

export const DeviceList: React.FC<Props> = ({
  devices,
  latestVersion = '',
  relayOk,
  activeRelayName,
  isFallbackDO,
  loading,
  onRefresh,
  onAddDevice,
  onConnect,
  onConnectKVM,
  onConnectVNC,
  onConnectWebRDP,
  onConnectRDP,
  onPushUpdate,
  onOpenServices,
  onUpdateDevice,
  onDeleteDevice,
  onWakeDevice,
  onShareDevice,
  onPowerAction,
  onToast,
}) => {
  const [selectedGroup, setSelectedGroup] = useState<string>('全部');
  const [keyword, setKeyword] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editSlug, setEditSlug] = useState('');
  const [editGroup, setEditGroup] = useState('');
  const [editRemark, setEditRemark] = useState('');
  const [editSshPort, setEditSshPort] = useState(22);
  const [copiedId, setCopiedId] = useState('');
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [wakingId, setWakingId] = useState<string | null>(null);
  const [powerMenuId, setPowerMenuId] = useState<string | null>(null);
  const [detailTarget, setDetailTarget] = useState<{ id: string; tab: 'hardware' | 'creds' } | null>(null);
  const [lanProbe, setLanProbe] = useState<Record<string, { ip: string; rtt_ms: number; self?: boolean }>>({});
  const lanProbeBackoffUntilRef = useRef<number>(0);

  useEffect(() => {
    if (!powerMenuId) return;
    const close = () => setPowerMenuId(null);
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, [powerMenuId]);

  // Real-time local LAN verification via loopback agent (http://127.0.0.1:18799/_rc_lan_probe),
  // which works cleanly from HTTPS pages AND even when Clash/VPN proxies hide the browser's WAN IP.
  useEffect(() => {
    const targets: string[] = [];
    for (const d of devices) {
      if (!d.online || !d.lan_port) continue;
      const ips = new Set<string>([...(d.lan_ips || []), ...(d.ip_local ? [d.ip_local] : [])]);
      for (const ip of ips) {
        if (
          ip.startsWith('192.168.') ||
          ip.startsWith('10.') ||
          /^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)
        ) {
          targets.push(`${ip}:${d.lan_port}`);
        }
      }
    }
    if (targets.length === 0 || Date.now() < lanProbeBackoffUntilRef.current) {
      return;
    }

    let cleanedUp = false;
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => ctrl.abort(), 1500);
    fetch(`http://127.0.0.1:18799/_rc_lan_probe?targets=${encodeURIComponent(targets.join(','))}`, {
      signal: ctrl.signal,
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((data: any) => {
        if (data?.ok && data?.reachable) {
          lanProbeBackoffUntilRef.current = 0;
          setLanProbe(data.reachable);
        }
      })
      .catch(() => {
        if (!cleanedUp) {
          // Back off for 60s when local loopback agent is unavailable so we don't spam ERR_CONNECTION_REFUSED
          lanProbeBackoffUntilRef.current = Date.now() + 60_000;
        }
      })
      .finally(() => window.clearTimeout(timer));
    return () => {
      cleanedUp = true;
      window.clearTimeout(timer);
      ctrl.abort();
    };
  }, [devices]);

  const groups = ['全部', ...Array.from(new Set(devices.map((d) => d.group_name || '默认分组')))];

  const filtered = devices.filter((d) => {
    if (selectedGroup !== '全部' && (d.group_name || '默认分组') !== selectedGroup) return false;
    if (keyword.trim()) {
      const q = keyword.toLowerCase();
      return (
        d.name.toLowerCase().includes(q) ||
        d.hostname.toLowerCase().includes(q) ||
        (d.slug || '').toLowerCase().includes(q) ||
        d.ip_local.toLowerCase().includes(q) ||
        d.remark.toLowerCase().includes(q)
      );
    }
    return true;
  });

  const onlineCount = devices.filter((d) => d.online).length;
  const outdatedOnlineCount = devices.filter(
    (d) => d.online && latestVersion && isOlderVersion(d.agent_version, latestVersion)
  ).length;

  const triggerUpdate = async (deviceId?: string) => {
    setUpdatingId(deviceId || '__all__');
    try {
      await onPushUpdate(deviceId);
    } finally {
      setTimeout(() => setUpdatingId(null), 1500);
    }
  };

  const startEdit = (d: DeviceItem) => {
    setEditingId(d.id);
    setEditName(d.name);
    setEditSlug(d.slug || '');
    setEditGroup(d.group_name || '默认分组');
    setEditRemark(d.remark || '');
    setEditSshPort(d.ssh_port || 22);
  };

  const saveEdit = async () => {
    if (!editingId) return;
    try {
      await onUpdateDevice(editingId, {
        name: editName.trim(),
        slug: editSlug.trim(),
        group_name: editGroup.trim() || '默认分组',
        remark: editRemark.trim(),
        ssh_port: editSshPort,
      });
      setEditingId(null);
    } catch (e: any) {
      onToast?.(e?.message || '更新设备信息失败');
    }
  };

  const copySshCmd = async (d: DeviceItem) => {
    const cmd = `ssh root@${d.domain}`;
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedId(d.id);
      setTimeout(() => setCopiedId(''), 1800);
    } catch {}
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <div
            className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-medium border ${
              relayOk
                ? isFallbackDO
                  ? 'border-border bg-secondary text-foreground/90'
                  : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                : 'border-amber-500/30 bg-amber-500/10 text-amber-300'
            }`}
          >
            {relayOk ? <Wifi className="w-3.5 h-3.5" /> : <WifiOff className="w-3.5 h-3.5" />}
            主中继：{activeRelayName || '国内 ECS'}（{relayOk ? '在线' : '应急 DO 接管中'}）
          </div>
          <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-xs border border-slate-700/80 bg-slate-800/60 text-slate-300">
            在线 <span className="font-semibold text-emerald-400">{onlineCount}</span> / {devices.length} 台
          </div>
          {outdatedOnlineCount > 0 && (
            <button
              onClick={() => triggerUpdate()}
              disabled={updatingId === '__all__'}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium border border-amber-500/40 bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 transition"
              title={`向 ${outdatedOnlineCount} 台旧版在线设备推送 OTA 更新至 v${latestVersion}`}
            >
              <ArrowUpCircle className={`w-3.5 h-3.5 ${updatingId === '__all__' ? 'animate-bounce' : ''}`} />
              一键推送更新 v{latestVersion} ({outdatedOnlineCount})
            </button>
          )}
        </div>

        <div className="flex items-center gap-2">
          <div className="relative flex-1 md:w-56">
            <Search className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="搜索设备名 / 域名 / IP"
              className="w-full rounded-lg border border-slate-700/80 bg-slate-900/80 pl-9 pr-3 py-1.5 text-sm text-slate-100 placeholder-slate-500 focus:border-foreground/40 focus:outline-none"
            />
          </div>
          <button
            onClick={onRefresh}
            disabled={loading}
            className="p-2 rounded-lg border border-slate-700/80 bg-slate-800/70 hover:bg-slate-700/70 text-slate-200 transition"
            title="刷新在线状态"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
          <button
            onClick={onAddDevice}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-primary hover:bg-primary/90 text-primary-foreground text-sm font-medium shadow-lg shadow-sm transition"
          >
            <Plus className="w-4 h-4" />
            添加设备
          </button>
        </div>
      </div>

      {groups.length > 2 && (
        <div className="flex flex-wrap gap-2">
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

      {filtered.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-700/80 bg-slate-900/40 p-12 text-center">
          <Monitor className="w-10 h-10 text-slate-600 mx-auto mb-3" />
          <div className="text-slate-300 font-medium">暂无受管设备</div>
          <p className="text-xs text-slate-500 mt-1.5">
            点击右上角「添加设备」复制一行命令全自动安装，或直接填 SSH 账密远程一键部署。
          </p>
          <button
            onClick={onAddDevice}
            className="mt-4 inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-primary hover:bg-primary/90 text-primary-foreground text-sm font-medium transition"
          >
            <Plus className="w-4 h-4" />
            立即添加第一台设备
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
          {filtered.map((d) => {
            const isEditing = editingId === d.id;
            const OsIcon = d.os === 'linux' && !d.has_display ? Server : d.os === 'darwin' ? Cpu : Monitor;

            return (
              <div
                key={d.id}
                className={`rounded-2xl border p-4 transition flex flex-col justify-between ${
                  d.online
                    ? 'border-slate-700/80 bg-secondary/90 hover:border-border'
                    : 'border-slate-800/80 bg-card/70 opacity-80'
                }`}
              >
                <div>
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-3 min-w-0">
                      <div
                        className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
                          d.online
                            ? 'bg-secondary text-foreground/90 border border-border'
                            : 'bg-slate-800 text-slate-500 border border-slate-700'
                        }`}
                      >
                        <OsIcon className="w-5 h-5" />
                      </div>
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span
                            className={`w-2 h-2 rounded-full shrink-0 ${
                              d.online ? 'bg-emerald-400 shadow-[0_0_8px_#34d399]' : 'bg-slate-600'
                            }`}
                          />
                          <h3 className="font-semibold text-slate-100 truncate">{d.name}</h3>
                          {d.online && (lanProbe[d.id] || d.same_lan_hint) && (
                            <span
                              title={
                                lanProbe[d.id]?.self
                                  ? '当前浏览器所在本机'
                                  : lanProbe[d.id]
                                  ? `局域网实测可达 (${lanProbe[d.id].ip} · ${lanProbe[d.id].rtt_ms}ms)，自动启用局域网直连加速`
                                  : '检测到与当前浏览器处于同一局域网（同公网段/同内网段），自动启用局域网直连加速'
                              }
                              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/30 text-[10px] text-emerald-300 shrink-0"
                            >
                              <Zap className="w-2.5 h-2.5" />
                              {lanProbe[d.id]?.self
                                ? '本机'
                                : lanProbe[d.id]
                                ? `同局域网 ${lanProbe[d.id].rtt_ms}ms`
                                : '同局域网'}
                            </span>
                          )}
                        </div>
                        <div className="text-xs text-slate-400 mt-0.5 flex items-center gap-1.5 flex-wrap">
                          <span>
                            {osLabel(d.os)} {d.arch}
                          </span>
                          <span>·</span>
                          <span className="px-1.5 py-0.2 rounded bg-slate-800 text-slate-300">
                            {d.group_name || '默认分组'}
                          </span>
                          {d.agent_version && (
                            <span className="font-mono text-[11px] text-slate-500">v{d.agent_version}</span>
                          )}
                          {d.online && latestVersion && isOlderVersion(d.agent_version, latestVersion) && (
                            <button
                              onClick={() => triggerUpdate(d.id)}
                              disabled={updatingId === d.id}
                              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/35 text-[10px] text-amber-300 transition"
                              title={`推送 OTA 自动升级到 v${latestVersion}`}
                            >
                              <ArrowUpCircle className="w-2.5 h-2.5" />
                              {updatingId === d.id ? '推送中...' : `升级 v${latestVersion}`}
                            </button>
                          )}
                          {d.via_edge_do && (
                            <span className="px-1.5 py-0.2 rounded bg-secondary text-foreground/90">应急 DO</span>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-1 shrink-0 relative">
                      <button
                        onClick={() => setDetailTarget({ id: d.id, tab: 'hardware' })}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-medium text-foreground/90 bg-secondary hover:bg-secondary border border-border transition"
                        title="查看硬件遥测与管理 SSH/RDP/VNC 加密账密"
                      >
                        <Info className="w-3 h-3" />
                        详情
                      </button>
                      {d.online && onShareDevice && (
                        <button
                          onClick={() => onShareDevice(d)}
                          className="p-1.5 rounded-lg text-foreground/90 hover:text-foreground/90 hover:bg-secondary transition"
                          title="生成临时访客分享链接"
                        >
                          <Share2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                      {d.online && onPowerAction && (
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            setPowerMenuId((cur) => (cur === d.id ? null : d.id));
                          }}
                          className="p-1.5 rounded-lg text-slate-400 hover:text-amber-300 hover:bg-slate-800 transition"
                          title="远程电源控制（锁屏/休眠/重启/关机）"
                        >
                          <Power className="w-3.5 h-3.5" />
                        </button>
                      )}
                      {powerMenuId === d.id && onPowerAction && (
                        <div
                          onClick={(e) => e.stopPropagation()}
                          className="absolute right-0 top-8 z-30 w-32 rounded-xl border border-slate-700 bg-secondary p-1.5 shadow-2xl space-y-0.5 text-xs"
                        >
                          {(
                            [
                              { id: 'lock', label: '锁屏', icon: Lock, danger: false },
                              { id: 'sleep', label: '休眠', icon: Moon, danger: false },
                              { id: 'reboot', label: '重启', icon: RotateCcw, danger: true },
                              { id: 'shutdown', label: '关机', icon: PowerOff, danger: true },
                            ] as const
                          ).map((pa) => {
                            const PIcon = pa.icon;
                            return (
                              <button
                                key={pa.id}
                                onClick={async () => {
                                  setPowerMenuId(null);
                                  const msg = pa.danger
                                    ? `高危操作确认：确定要对设备「${d.name}」执行【${pa.label}】吗？`
                                    : `确定要对设备「${d.name}」执行【${pa.label}】吗？`;
                                  if (!window.confirm(msg)) return;
                                  await onPowerAction(d, pa.id);
                                }}
                                className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-[11px] text-left transition ${
                                  pa.danger
                                    ? 'text-rose-300 hover:bg-rose-500/15'
                                    : 'text-slate-200 hover:bg-slate-800'
                                }`}
                              >
                                <PIcon className="w-3.5 h-3.5" />
                                {pa.label}
                              </button>
                            );
                          })}
                        </div>
                      )}
                      <button
                        onClick={() => startEdit(d)}
                        className="p-1.5 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition"
                        title="编辑名称、专属域名与 SSH 端口"
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                      </button>
                      <button
                        onClick={async () => {
                          if (window.confirm(`确定移除设备「${d.name}」吗？同时会删除关联的子服务映射。`)) {
                            try {
                              await onDeleteDevice(d.id);
                            } catch (e: any) {
                              onToast?.(e?.message || '移除设备失败');
                            }
                          }
                        }}
                        className="p-1.5 rounded-lg text-slate-400 hover:text-rose-400 hover:bg-rose-500/10 transition"
                        title="解绑并删除设备"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  {/* Compact mini hardware telemetry line */}
                  {d.hardware && !isEditing && (
                    <button
                      type="button"
                      onClick={() => setDetailTarget({ id: d.id, tab: 'hardware' })}
                      className="mt-2.5 w-full text-left flex items-center gap-1.5 rounded-lg border border-slate-800/90 bg-slate-900/75 hover:border-border hover:bg-slate-900 px-2.5 py-1.5 text-[11px] text-slate-300 font-mono transition"
                      title="点击查看完整硬件与网络详情"
                    >
                      <Cpu className="w-3 h-3 text-foreground/90 shrink-0" />
                      <span className="truncate">{formatMiniHardware(d.hardware)}</span>
                    </button>
                  )}

                  {/* Dedicated domain row */}
                  {d.domain && !isEditing && (
                    <div className="mt-3 flex items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950/70 px-2.5 py-1.5 text-[11px]">
                      <a
                        href={`https://${d.domain}`}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1.5 font-mono text-foreground/90 hover:text-foreground/90 truncate"
                        title="打开设备专属远程/SSH 入口"
                      >
                        <Globe className="w-3 h-3 shrink-0" />
                        <span className="truncate">{d.domain}</span>
                        <ExternalLink className="w-2.5 h-2.5 shrink-0 opacity-70" />
                      </a>
                      <button
                        onClick={() => copySshCmd(d)}
                        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 shrink-0 transition"
                        title="复制本机 SSH 命令"
                      >
                        {copiedId === d.id ? (
                          <Check className="w-3 h-3 text-emerald-400" />
                        ) : (
                          <Copy className="w-3 h-3" />
                        )}
                        SSH
                      </button>
                    </div>
                  )}

                  {isEditing ? (
                    <div className="mt-3 space-y-2 rounded-xl bg-slate-900/90 p-3 border border-slate-700">
                      <input
                        value={editName}
                        onChange={(e) => setEditName(e.target.value)}
                        placeholder="设备名称"
                        className="w-full rounded bg-slate-950 border border-slate-700 px-2.5 py-1.5 text-xs text-white"
                      />
                      <div className="grid grid-cols-3 gap-2">
                        <div className="col-span-2 flex items-center rounded bg-slate-950 border border-slate-700 overflow-hidden">
                          <span className="px-2 text-[11px] text-slate-500">r-</span>
                          <input
                            value={editSlug}
                            onChange={(e) => setEditSlug(e.target.value)}
                            placeholder="专属域名"
                            className="w-full bg-transparent px-1 py-1.5 text-xs text-white focus:outline-none"
                          />
                        </div>
                        <input
                          type="number"
                          value={editSshPort}
                          onChange={(e) => setEditSshPort(Number(e.target.value) || 22)}
                          placeholder="SSH 端口"
                          className="rounded bg-slate-950 border border-slate-700 px-2 py-1.5 text-xs text-white"
                        />
                      </div>
                      <input
                        value={editGroup}
                        onChange={(e) => setEditGroup(e.target.value)}
                        placeholder="分组"
                        className="w-full rounded bg-slate-950 border border-slate-700 px-2.5 py-1.5 text-xs text-white"
                      />
                      <input
                        value={editRemark}
                        onChange={(e) => setEditRemark(e.target.value)}
                        placeholder="备注"
                        className="w-full rounded bg-slate-950 border border-slate-700 px-2.5 py-1.5 text-xs text-white"
                      />
                      <div className="flex justify-end gap-2 pt-1">
                        <button
                          onClick={() => setEditingId(null)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-slate-800 text-xs text-slate-300"
                        >
                          <X className="w-3 h-3" /> 取消
                        </button>
                        <button
                          onClick={saveEdit}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-primary text-xs text-primary-foreground"
                        >
                          <Check className="w-3 h-3" /> 保存
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="mt-2.5 grid grid-cols-2 gap-2 text-xs text-slate-400 bg-slate-900/60 rounded-xl p-2.5 border border-slate-800/80">
                      <div>
                        <div className="text-[11px] text-slate-500">内网 IP / 端口</div>
                        <div className="font-mono text-slate-200 truncate mt-0.5">
                          {d.ip_local || d.hostname || '-'}
                        </div>
                      </div>
                      <div>
                        <div className="text-[11px] text-slate-500">状态 / 子服务</div>
                        <div className="text-slate-200 truncate mt-0.5 flex items-center justify-between gap-1">
                          <span className="truncate">
                            {d.online
                              ? d.screens?.length
                                ? `${d.screens.length} 屏`
                                : '在线(无屏)'
                              : `离线·${formatTimeAgo(d.last_seen_at)}`}
                          </span>
                          <button
                            onClick={() => onOpenServices(d.id)}
                            className="text-[11px] text-foreground/90 hover:underline shrink-0"
                          >
                            {d.service_count > 0 ? `${d.service_count} 服务` : '+服务'}
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>

                {/* Action buttons (only show Native VNC when target device actually has port 5900 open!) */}
                <div className="mt-3.5 flex flex-wrap items-center gap-1.5">
                  {!d.online && onWakeDevice && Boolean(d.mac_addresses?.length) && (
                    <button
                      disabled={wakingId === d.id}
                      onClick={async () => {
                        setWakingId(d.id);
                        try {
                          await onWakeDevice(d);
                        } finally {
                          setWakingId(null);
                        }
                      }}
                      className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl border border-amber-500/45 bg-amber-500/15 hover:bg-amber-500/25 disabled:opacity-50 text-amber-300 text-xs font-semibold transition"
                      title={`向 ${d.mac_addresses![0]} 发送 Wake-on-LAN 唤醒包`}
                    >
                      {wakingId === d.id ? (
                        <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Zap className="w-3.5 h-3.5" />
                      )}
                      ⚡ WoL 唤醒 ({d.mac_addresses![0]})
                    </button>
                  )}
                  {d.has_display && (
                    <>
                      <button
                        disabled={!d.online}
                        onClick={() => onConnect(d, 'full')}
                        className="flex-1 min-w-[72px] inline-flex items-center justify-center gap-1 px-2.5 py-2 rounded-xl bg-primary hover:bg-primary disabled:bg-slate-800 disabled:text-slate-500 text-primary-foreground text-xs font-medium transition"
                      >
                        <Monitor className="w-3.5 h-3.5" />
                        桌面
                      </button>
                      <button
                        disabled={!d.online}
                        onClick={() => onConnectKVM(d)}
                        className="inline-flex items-center justify-center gap-1 px-2.5 py-2 rounded-xl border border-border bg-secondary hover:bg-accent disabled:border-slate-800 disabled:bg-slate-800 disabled:text-slate-500 text-foreground/90 text-xs font-medium transition"
                        title="纯键鼠 KVM 控制模式（0 Mbps 视频流量，仅操控鼠标键盘）"
                      >
                        <Keyboard className="w-3.5 h-3.5" />
                        纯键鼠
                      </button>
                    </>
                  )}
                  {d.has_rdp && (
                    <>
                      <button
                        disabled={!d.online}
                        onClick={() => onConnectWebRDP(d, 3389)}
                        className="flex-1 min-w-[82px] inline-flex items-center justify-center gap-1 px-2.5 py-2 rounded-xl bg-secondary hover:bg-primary disabled:bg-slate-800 disabled:text-slate-500 text-primary-foreground text-xs font-medium transition"
                        title="浏览器原生网页 RDP（23ms WebRTC 直连国内 ECS guacd，免客户端）"
                      >
                        <Globe className="w-3.5 h-3.5" />
                        网页RDP
                      </button>
                      <button
                        disabled={!d.online}
                        onClick={() => onConnectRDP(d, 3389)}
                        className="flex-1 min-w-[82px] inline-flex items-center justify-center gap-1 px-2.5 py-2 rounded-xl bg-secondary hover:bg-primary disabled:bg-slate-800 disabled:text-slate-500 text-primary-foreground text-xs font-medium transition"
                        title="一键拉起 Windows 原生远程桌面 (mstsc / RDP 3389)"
                      >
                        <Monitor className="w-3.5 h-3.5" />
                        原生RDP
                      </button>
                    </>
                  )}
                  {d.has_vnc && (
                    <button
                      disabled={!d.online}
                      onClick={() => onConnectVNC(d, 5900)}
                      className="flex-1 min-w-[82px] inline-flex items-center justify-center gap-1 px-2.5 py-2 rounded-xl bg-secondary hover:bg-primary disabled:bg-slate-800 disabled:text-slate-500 text-primary-foreground text-xs font-medium transition"
                      title="网页直连系统原生 VNC / macOS 屏幕共享 (5900)"
                    >
                      <Monitor className="w-3.5 h-3.5" />
                      原生VNC
                    </button>
                  )}
                  <button
                    disabled={!d.online}
                    onClick={() => onConnect(d, 'ssh')}
                    className="flex-1 min-w-[82px] inline-flex items-center justify-center gap-1 px-2.5 py-2 rounded-xl bg-emerald-600/90 hover:bg-emerald-500 disabled:bg-slate-800 disabled:text-slate-500 text-white text-xs font-medium transition"
                  >
                    <Lock className="w-3.5 h-3.5" />
                    密码SSH
                  </button>
                  <button
                    disabled={!d.online}
                    onClick={() => onConnect(d, 'terminal')}
                    className="flex-1 min-w-[72px] inline-flex items-center justify-center gap-1 px-2.5 py-2 rounded-xl border border-slate-700 bg-slate-800/80 hover:bg-slate-700/80 disabled:opacity-40 text-slate-100 text-xs font-medium transition"
                  >
                    <Terminal className="w-3.5 h-3.5" />
                    终端
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {detailTarget && (() => {
        const activeDev = devices.find((x) => x.id === detailTarget.id);
        if (!activeDev) return null;
        return (
          <DeviceDetailModal
            device={activeDev}
            initialTab={detailTarget.tab}
            latestVersion={latestVersion}
            onClose={() => setDetailTarget(null)}
            onPushUpdate={onPushUpdate}
            onCredentialsChanged={onRefresh}
            onToast={onToast}
          />
        );
      })()}
    </div>
  );
};
