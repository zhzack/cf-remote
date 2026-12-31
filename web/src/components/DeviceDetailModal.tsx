import React, { useEffect, useState } from 'react';
import { Dialog, DialogContent } from '@b1uegrey/ui';
import {
  X,
  Cpu,
  HardDrive,
  MemoryStick,
  Monitor,
  Network,
  Shield,
  KeyRound,
  Eye,
  EyeOff,
  Save,
  Trash2,
  Clock,
  Globe,
  Check,
  Copy,
  ArrowUpCircle,
  Lock,
  Sparkles,
  ExternalLink,
  RefreshCw,
  ChevronDown,
  ChevronRight,
  ShieldAlert,
} from 'lucide-react';
import { DeviceItem } from '../types';
import { fetchApi } from '../api';

type RdpSecurity = 'any' | 'nla' | 'tls' | 'rdp';

interface Props {
  device: DeviceItem;
  initialTab?: 'hardware' | 'creds';
  latestVersion?: string;
  onClose: () => void;
  onPushUpdate?: (deviceId?: string) => Promise<void>;
  onCredentialsChanged?: () => void;
  onToast?: (msg: string) => void;
}

function formatUptime(sec: number): string {
  if (!sec || sec < 0) return '-';
  const days = Math.floor(sec / 86400);
  const hours = Math.floor((sec % 86400) / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  if (days > 0) return `${days}天 ${hours}小时`;
  if (hours > 0) return `${hours}小时 ${mins}分钟`;
  return `${Math.max(1, mins)}分钟`;
}

function clampPct(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.max(0, Math.min(100, Math.round(val)));
}

function barColor(pct: number, normalCls = 'bg-primary'): string {
  if (pct >= 90) return 'bg-rose-500';
  if (pct >= 75) return 'bg-amber-500';
  return normalCls;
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

export const DeviceDetailModal: React.FC<Props> = ({
  device,
  initialTab = 'hardware',
  latestVersion = '',
  onClose,
  onPushUpdate,
  onCredentialsChanged,
  onToast,
}) => {
  const [activeTab, setActiveTab] = useState<'hardware' | 'creds'>(initialTab);
  const [credSubTab, setCredSubTab] = useState<'ssh' | 'rdp' | 'vnc'>('ssh');

  // Credentials state
  const [credsLoading, setCredsLoading] = useState(true);
  const [credsError, setCredsError] = useState('');
  const [savingKind, setSavingKind] = useState<'ssh' | 'rdp' | 'vnc' | null>(null);
  const [clearingKind, setClearingKind] = useState<'ssh' | 'rdp' | 'vnc' | null>(null);
  const [localToast, setLocalToast] = useState<{ text: string; ok: boolean } | null>(null);

  const [hasSsh, setHasSsh] = useState(Boolean(device.has_saved_ssh_creds));
  const [hasRdp, setHasRdp] = useState(Boolean(device.has_saved_rdp_creds));
  const [hasVnc, setHasVnc] = useState(Boolean(device.has_saved_vnc_creds));

  // SSH form
  const [sshUser, setSshUser] = useState('');
  const [sshPass, setSshPass] = useState('');
  const [sshPort, setSshPort] = useState<number>(device.ssh_port || 22);
  const [sshKey, setSshKey] = useState('');
  const [showSshPass, setShowSshPass] = useState(false);

  // RDP form
  const [rdpUser, setRdpUser] = useState('');
  const [rdpPass, setRdpPass] = useState('');
  const [rdpDomain, setRdpDomain] = useState('');
  const [rdpSecurity, setRdpSecurity] = useState<RdpSecurity>('any');
  const [showRdpPass, setShowRdpPass] = useState(false);

  // VNC form
  const [vncUser, setVncUser] = useState('');
  const [vncPass, setVncPass] = useState('');
  const [showVncPass, setShowVncPass] = useState(false);

  const [copiedDomain, setCopiedDomain] = useState(false);
  const [updatingOta, setUpdatingOta] = useState(false);
  const [showUacGuide, setShowUacGuide] = useState(false);
  const [copiedUacCmd, setCopiedUacCmd] = useState<'' | 'install' | 'uninstall'>('');

  const notify = (text: string, ok = true) => {
    setLocalToast({ text, ok });
    onToast?.(text);
    window.setTimeout(() => {
      setLocalToast((cur) => (cur?.text === text ? null : cur));
    }, 2800);
  };

  const loadCredentials = async () => {
    setCredsLoading(true);
    setCredsError('');
    try {
      const res = await fetchApi<{
        ssh?: { username?: string; password?: string; port?: number; private_key?: string } | null;
        rdp?: { username?: string; password?: string; domain?: string; security?: RdpSecurity } | null;
        vnc?: { username?: string; password?: string } | null;
      }>(`/api/devices/${device.id}/credentials`);

      if (res?.ssh) {
        setSshUser(res.ssh.username || '');
        setSshPass(res.ssh.password || '');
        setSshPort(res.ssh.port || device.ssh_port || 22);
        setSshKey(res.ssh.private_key || '');
        setHasSsh(Boolean(res.ssh.username || res.ssh.password || res.ssh.private_key));
      } else {
        setSshUser('');
        setSshPass('');
        setSshPort(device.ssh_port || 22);
        setSshKey('');
        setHasSsh(false);
      }

      if (res?.rdp) {
        setRdpUser(res.rdp.username || '');
        setRdpPass(res.rdp.password || '');
        setRdpDomain(res.rdp.domain || '');
        const sec = res.rdp.security;
        setRdpSecurity(sec === 'nla' || sec === 'tls' || sec === 'rdp' ? sec : 'any');
        setHasRdp(Boolean(res.rdp.username || res.rdp.password));
      } else {
        setRdpUser('');
        setRdpPass('');
        setRdpDomain('');
        setRdpSecurity('any');
        setHasRdp(false);
      }

      if (res?.vnc) {
        setVncUser(res.vnc.username || '');
        setVncPass(res.vnc.password || '');
        setHasVnc(Boolean(res.vnc.username || res.vnc.password));
      } else {
        setVncUser('');
        setVncPass('');
        setHasVnc(false);
      }
    } catch (e: any) {
      setCredsError(e?.message || '读取加密账密失败');
    } finally {
      setCredsLoading(false);
    }
  };

  useEffect(() => {
    loadCredentials();
  }, [device.id]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const handleSaveCreds = async (kind: 'ssh' | 'rdp' | 'vnc') => {
    setSavingKind(kind);
    try {
      const payload: Record<string, unknown> = {};
      if (kind === 'ssh') {
        payload.ssh = {
          username: sshUser.trim(),
          password: sshPass,
          port: Number(sshPort) || 22,
          private_key: sshKey.trim(),
        };
      } else if (kind === 'rdp') {
        payload.rdp = {
          username: rdpUser.trim(),
          password: rdpPass,
          domain: rdpDomain.trim(),
          security: rdpSecurity,
        };
      } else {
        payload.vnc = {
          username: vncUser.trim(),
          password: vncPass,
        };
      }

      await fetchApi(`/api/devices/${device.id}/credentials`, {
        method: 'PUT',
        body: JSON.stringify(payload),
      });

      if (kind === 'ssh') setHasSsh(Boolean(sshUser.trim() || sshPass || sshKey.trim()));
      if (kind === 'rdp') setHasRdp(Boolean(rdpUser.trim() || rdpPass));
      if (kind === 'vnc') setHasVnc(Boolean(vncUser.trim() || vncPass));

      onCredentialsChanged?.();
      notify(`${kind.toUpperCase()} 账密已通过 AES-256-GCM 加密保存至 D1`);
    } catch (e: any) {
      notify(e?.message || `保存 ${kind.toUpperCase()} 账密失败`, false);
    } finally {
      setSavingKind(null);
    }
  };

  const handleClearCreds = async (kind: 'ssh' | 'rdp' | 'vnc') => {
    setClearingKind(kind);
    try {
      await fetchApi(`/api/devices/${device.id}/credentials?kind=${kind}`, {
        method: 'DELETE',
      });
      if (kind === 'ssh') {
        setSshUser('');
        setSshPass('');
        setSshPort(device.ssh_port || 22);
        setSshKey('');
        setHasSsh(false);
      } else if (kind === 'rdp') {
        setRdpUser('');
        setRdpPass('');
        setRdpDomain('');
        setRdpSecurity('any');
        setHasRdp(false);
      } else {
        setVncUser('');
        setVncPass('');
        setHasVnc(false);
      }
      onCredentialsChanged?.();
      notify(`已清除 ${kind.toUpperCase()} 云端加密凭据`);
    } catch (e: any) {
      notify(e?.message || `清除 ${kind.toUpperCase()} 账密失败`, false);
    } finally {
      setClearingKind(null);
    }
  };

  const hw = device.hardware || null;
  const cpuPct = hw ? clampPct(hw.cpu_usage_pct) : 0;
  const memPct = hw && hw.mem_total_mb > 0 ? clampPct((hw.mem_used_mb / hw.mem_total_mb) * 100) : 0;
  const diskPct = hw && hw.disk_total_gb > 0 ? clampPct((hw.disk_used_gb / hw.disk_total_gb) * 100) : 0;

  const allLanIps = Array.from(
    new Set([...(device.lan_ips || []), ...(device.ip_local ? [device.ip_local] : [])].filter(Boolean))
  );

  return (
    <Dialog open={true} onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        hideCloseButton
        className="w-full max-w-2xl max-h-[88vh] flex flex-col p-0 gap-0 rounded-2xl border border-border bg-card shadow-2xl overflow-hidden"
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-3 px-5 py-4 border-b border-slate-800 bg-card">
          <div className="flex items-center gap-3 min-w-0">
            <div
              className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 border ${
                device.online
                  ? 'bg-secondary text-foreground/90 border-border'
                  : 'bg-slate-800 text-slate-500 border-slate-700'
              }`}
            >
              <Monitor className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span
                  className={`w-2 h-2 rounded-full shrink-0 ${
                    device.online ? 'bg-emerald-400 shadow-[0_0_8px_#34d399]' : 'bg-slate-600'
                  }`}
                />
                <h2 className="text-sm font-semibold text-white truncate">{device.name}</h2>
                <span className="px-1.5 py-0.5 rounded bg-slate-800 text-[10px] text-slate-300 shrink-0">
                  {osLabel(device.os)} {device.arch}
                </span>
                {device.agent_version && (
                  <span className="font-mono text-[10px] text-slate-500 shrink-0">v{device.agent_version}</span>
                )}
              </div>
              <div className="text-[11px] text-slate-400 truncate mt-0.5 font-mono">
                {device.hostname || device.id}
                {device.group_name ? ` · ${device.group_name}` : ''}
              </div>
            </div>
          </div>

          <button
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition"
            title="关闭"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Main Modal Tabs */}
        <div className="flex items-center gap-1 px-5 pt-3 pb-2 border-b border-slate-800/80 bg-card">
          <button
            onClick={() => setActiveTab('hardware')}
            className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-medium transition ${
              activeTab === 'hardware'
                ? 'bg-primary text-primary-foreground shadow-sm'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/70'
            }`}
          >
            <Cpu className="w-3.5 h-3.5" />
            硬件与网络信息
          </button>
          <button
            onClick={() => setActiveTab('creds')}
            className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-medium transition ${
              activeTab === 'creds'
                ? 'bg-primary text-primary-foreground shadow-sm'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/70'
            }`}
          >
            <KeyRound className="w-3.5 h-3.5" />
            SSH / RDP / VNC 加密账密
            {(hasSsh || hasRdp || hasVnc) && (
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
            )}
          </button>
        </div>

        {/* Inline Toast */}
        {localToast && (
          <div
            className={`mx-5 mt-3 rounded-xl border px-3 py-2 text-xs flex items-center gap-2 ${
              localToast.ok
                ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                : 'border-rose-500/40 bg-rose-500/10 text-rose-300'
            }`}
          >
            {localToast.ok ? <Check className="w-3.5 h-3.5 shrink-0" /> : <X className="w-3.5 h-3.5 shrink-0" />}
            <span>{localToast.text}</span>
          </div>
        )}

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          {activeTab === 'hardware' ? (
            <>
              {/* Hardware Telemetry Section */}
              {hw ? (
                <div className="space-y-3">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {/* CPU */}
                    <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3.5 space-y-2">
                      <div className="flex items-center justify-between text-xs">
                        <span className="inline-flex items-center gap-1.5 text-slate-300 font-medium">
                          <Cpu className="w-3.5 h-3.5 text-foreground/90" />
                          处理器 (CPU)
                        </span>
                        <span className="font-mono font-semibold text-foreground/90">{cpuPct}%</span>
                      </div>
                      <div className="text-[11px] text-slate-200 truncate" title={hw.cpu_model}>
                        {hw.cpu_model || `${hw.cpu_cores || device.cpu_cores || '-'} 核处理器`}
                      </div>
                      <div className="w-full h-1.5 rounded-full bg-slate-800 overflow-hidden">
                        <div
                          style={{ width: `${cpuPct}%` }}
                          className={`h-full rounded-full transition-all ${barColor(cpuPct, 'bg-primary')}`}
                        />
                      </div>
                      <div className="text-[11px] text-slate-500">
                        核心数：{hw.cpu_cores || device.cpu_cores || '-'} 核 · 架构 {device.arch || '-'}
                      </div>
                    </div>

                    {/* RAM */}
                    <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3.5 space-y-2">
                      <div className="flex items-center justify-between text-xs">
                        <span className="inline-flex items-center gap-1.5 text-slate-300 font-medium">
                          <MemoryStick className="w-3.5 h-3.5 text-emerald-400" />
                          内存 (RAM)
                        </span>
                        <span className="font-mono font-semibold text-emerald-300">{memPct}%</span>
                      </div>
                      <div className="text-[11px] font-mono text-slate-200">
                        {(hw.mem_used_mb / 1024).toFixed(1)} GB / {(hw.mem_total_mb / 1024).toFixed(1)} GB
                      </div>
                      <div className="w-full h-1.5 rounded-full bg-slate-800 overflow-hidden">
                        <div
                          style={{ width: `${memPct}%` }}
                          className={`h-full rounded-full transition-all ${barColor(memPct, 'bg-emerald-500')}`}
                        />
                      </div>
                      <div className="text-[11px] text-slate-500">
                        可用：{Math.max(0, (hw.mem_total_mb - hw.mem_used_mb) / 1024).toFixed(1)} GB
                      </div>
                    </div>
                  </div>

                  {/* Disk & Uptime */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3.5 space-y-2">
                      <div className="flex items-center justify-between text-xs">
                        <span className="inline-flex items-center gap-1.5 text-slate-300 font-medium">
                          <HardDrive className="w-3.5 h-3.5 text-foreground/90" />
                          系统磁盘
                        </span>
                        <span className="font-mono font-semibold text-foreground/90">{diskPct}%</span>
                      </div>
                      <div className="text-[11px] font-mono text-slate-200">
                        {hw.disk_used_gb.toFixed(1)} GB / {hw.disk_total_gb.toFixed(1)} GB
                      </div>
                      <div className="w-full h-1.5 rounded-full bg-slate-800 overflow-hidden">
                        <div
                          style={{ width: `${diskPct}%` }}
                          className={`h-full rounded-full transition-all ${barColor(diskPct, 'bg-primary')}`}
                        />
                      </div>
                    </div>

                    <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3.5 flex flex-col justify-between">
                      <div className="flex items-center gap-1.5 text-xs text-slate-300 font-medium">
                        <Clock className="w-3.5 h-3.5 text-foreground/90" />
                        系统运行时长 (Uptime)
                      </div>
                      <div className="text-base font-semibold text-white mt-1.5">
                        {formatUptime(hw.uptime_sec)}
                      </div>
                      <div className="text-[11px] text-slate-500 mt-1">
                        {device.screens?.length ? `${device.screens.length} 个显示器` : '无头/服务器模式'}
                      </div>
                    </div>
                  </div>

                  {/* GPU Cards */}
                  {hw.gpus && hw.gpus.length > 0 && (
                    <div className="space-y-2">
                      <div className="text-xs font-medium text-slate-300 flex items-center gap-1.5">
                        <Sparkles className="w-3.5 h-3.5 text-foreground/90" />
                        图形处理器 (GPU · {hw.gpus.length})
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                        {hw.gpus.map((g, idx) => (
                          <div
                            key={`${g.name}-${idx}`}
                            className="rounded-xl border border-border bg-secondary p-3 space-y-1.5"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="text-xs font-medium text-slate-100 truncate" title={g.name}>
                                {g.name}
                              </div>
                              {typeof g.util_pct === 'number' && (
                                <span className="font-mono text-[11px] text-foreground/90 shrink-0">
                                  {clampPct(g.util_pct)}%
                                </span>
                              )}
                            </div>
                            <div className="flex items-center justify-between text-[11px] text-slate-400">
                              <span>
                                {g.vram_mb && g.vram_mb > 0
                                  ? `显存 ${(g.vram_mb / 1024).toFixed(g.vram_mb >= 1024 ? 1 : 2)} GB`
                                  : '共享内存 / 集成 GPU'}
                              </span>
                            </div>
                            {typeof g.util_pct === 'number' && (
                              <div className="w-full h-1 rounded-full bg-slate-800 overflow-hidden">
                                <div
                                  style={{ width: `${clampPct(g.util_pct)}%` }}
                                  className="h-full rounded-full bg-primary"
                                />
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <div className="rounded-xl border border-dashed border-slate-700/80 bg-slate-900/50 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="space-y-1">
                    <div className="text-xs font-medium text-slate-200">暂未采集到实时硬件遥测数据</div>
                    <p className="text-[11px] text-slate-400 leading-relaxed">
                      {device.online
                        ? `当前 Agent (v${device.agent_version || '旧版'}) 尚未上报 CPU / 内存 / GPU 遥测，点击右侧推送 OTA 升级即可实时查看。`
                        : '该设备当前离线，待设备重新上线（新版 Agent）后将自动上报硬件与负载状态。'}
                    </p>
                  </div>
                  {device.online && onPushUpdate && (
                    <button
                      disabled={updatingOta}
                      onClick={async () => {
                        setUpdatingOta(true);
                        try {
                          await onPushUpdate(device.id);
                        } finally {
                          setUpdatingOta(false);
                        }
                      }}
                      className="inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/40 text-amber-300 text-xs font-medium shrink-0 transition"
                    >
                      <ArrowUpCircle className={`w-3.5 h-3.5 ${updatingOta ? 'animate-bounce' : ''}`} />
                      {updatingOta ? '推送中...' : latestVersion ? `OTA 升级 v${latestVersion}` : '推送 OTA 更新'}
                    </button>
                  )}
                </div>
              )}

              {/* Network & Capabilities Section */}
              <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-4 space-y-3">
                <div className="text-xs font-medium text-slate-200 flex items-center gap-1.5">
                  <Network className="w-3.5 h-3.5 text-foreground/90" />
                  网络与能力详情
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  <div className="rounded-lg bg-slate-950/70 border border-slate-800/80 p-2.5">
                    <div className="text-[10px] text-slate-500">主内网 IP</div>
                    <div className="font-mono text-slate-200 mt-0.5">{device.ip_local || '-'}</div>
                  </div>
                  <div className="rounded-lg bg-slate-950/70 border border-slate-800/80 p-2.5">
                    <div className="text-[10px] text-slate-500">公网出口 IP</div>
                    <div className="font-mono text-slate-200 mt-0.5 truncate" title={device.ip_public}>
                      {device.ip_public || '-'}
                    </div>
                  </div>
                  <div className="rounded-lg bg-slate-950/70 border border-slate-800/80 p-2.5">
                    <div className="text-[10px] text-slate-500">SSH 端口 / 局域网探测端口</div>
                    <div className="font-mono text-slate-200 mt-0.5">
                      SSH :{device.ssh_port || 22} · LAN :{device.lan_port || '-'}
                    </div>
                  </div>
                  <div className="rounded-lg bg-slate-950/70 border border-slate-800/80 p-2.5">
                    <div className="text-[10px] text-slate-500">专属远程域名</div>
                    <div className="flex items-center justify-between gap-1.5 mt-0.5">
                      {device.domain ? (
                        <>
                          <a
                            href={`https://${device.domain}`}
                            target="_blank"
                            rel="noreferrer"
                            className="font-mono text-foreground/90 hover:underline truncate inline-flex items-center gap-1"
                          >
                            <Globe className="w-3 h-3 shrink-0" />
                            <span className="truncate">{device.domain}</span>
                            <ExternalLink className="w-2.5 h-2.5 shrink-0" />
                          </a>
                          <button
                            onClick={async () => {
                              try {
                                await navigator.clipboard.writeText(device.domain);
                                setCopiedDomain(true);
                                setTimeout(() => setCopiedDomain(false), 1600);
                              } catch {}
                            }}
                            className="p-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 shrink-0"
                            title="复制域名"
                          >
                            {copiedDomain ? (
                              <Check className="w-3 h-3 text-emerald-400" />
                            ) : (
                              <Copy className="w-3 h-3" />
                            )}
                          </button>
                        </>
                      ) : (
                        <span className="text-slate-500">-</span>
                      )}
                    </div>
                  </div>
                </div>

                {allLanIps.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-[11px] text-slate-500">全部局域网网卡 IP ({allLanIps.length})</div>
                    <div className="flex flex-wrap gap-1.5">
                      {allLanIps.map((ip) => (
                        <span
                          key={ip}
                          className="px-2 py-0.5 rounded-md bg-slate-950 border border-slate-800 font-mono text-[11px] text-slate-300"
                        >
                          {ip}
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                <div className="space-y-1.5 pt-1">
                  <div className="text-[11px] text-slate-500">支持能力与组件</div>
                  <div className="flex flex-wrap gap-1.5 text-[11px]">
                    <span
                      className={`px-2 py-0.5 rounded-full border ${
                        device.has_display
                          ? 'border-border bg-secondary text-foreground/90'
                          : 'border-slate-700 bg-slate-800/70 text-slate-500'
                      }`}
                    >
                      桌面 {device.has_display ? `(${device.screens?.length || 1}屏)` : '无'}
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded-full border ${
                        device.has_rdp
                          ? 'border-border bg-secondary text-foreground/90'
                          : 'border-slate-700 bg-slate-800/70 text-slate-500'
                      }`}
                    >
                      RDP {device.has_rdp ? '已开启' : '未检测到'}
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded-full border ${
                        device.has_vnc
                          ? 'border-border bg-secondary text-foreground/90'
                          : 'border-slate-700 bg-slate-800/70 text-slate-500'
                      }`}
                    >
                      VNC {device.has_vnc ? '已开启' : '未检测到'}
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded-full border ${
                        device.has_ffmpeg
                          ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                          : 'border-slate-700 bg-slate-800/70 text-slate-500'
                      }`}
                    >
                      FFmpeg {device.has_ffmpeg ? 'H.264/音频就绪' : '未安装'}
                    </span>
                    <span className="px-2 py-0.5 rounded-full border border-slate-700 bg-slate-800/80 text-slate-300 font-mono">
                      Agent v{device.agent_version || '-'}
                    </span>
                  </div>
                </div>
              </div>

              {/* Windows UAC & Lock-Screen Elevation Guide (Collapsible) */}
              {(device.os || '').toLowerCase() === 'windows' && (
                <div className="rounded-xl border border-amber-500/25 bg-amber-500/[0.04] overflow-hidden">
                  <button
                    type="button"
                    onClick={() => setShowUacGuide((v) => !v)}
                    className="w-full flex items-center justify-between gap-2 px-4 py-3 text-left hover:bg-amber-500/[0.06] transition"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <ShieldAlert className="w-4 h-4 text-amber-400 shrink-0" />
                      <span className="text-xs font-medium text-amber-200 truncate">
                        Windows UAC 弹窗 &amp; 锁屏穿透（系统服务提权）
                      </span>
                    </div>
                    {showUacGuide ? (
                      <ChevronDown className="w-4 h-4 text-amber-300/80 shrink-0" />
                    ) : (
                      <ChevronRight className="w-4 h-4 text-amber-300/80 shrink-0" />
                    )}
                  </button>

                  {showUacGuide && (
                    <div className="px-4 pb-3.5 pt-0.5 space-y-2.5 border-t border-amber-500/15 text-[11px]">
                      <p className="text-slate-300 leading-relaxed pt-2">
                        将 Agent 注册为 Windows <code className="px-1 py-0.5 rounded bg-slate-800 text-amber-300 font-mono">LocalSystem</code> 系统服务后，可在 WebRTC 远程桌面中直接点击管理员 UAC 提权弹窗、操作高权限窗口以及解锁 Windows 锁屏界面。请以<span className="text-amber-200 font-medium">管理员身份运行 PowerShell</span>执行：
                      </p>

                      <div className="rounded-lg border border-slate-800 bg-slate-950/85 p-2.5 space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[10px] text-emerald-300 font-medium">安装并启用系统服务提权</span>
                          <button
                            type="button"
                            onClick={async () => {
                              try {
                                await navigator.clipboard.writeText('remote-agent install-system-service');
                                setCopiedUacCmd('install');
                                window.setTimeout(() => setCopiedUacCmd(''), 1800);
                              } catch {}
                            }}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 text-[10px] transition"
                          >
                            {copiedUacCmd === 'install' ? (
                              <>
                                <Check className="w-3 h-3 text-emerald-400" />
                                <span className="text-emerald-300">已复制</span>
                              </>
                            ) : (
                              <>
                                <Copy className="w-3 h-3" />
                                <span>复制命令</span>
                              </>
                            )}
                          </button>
                        </div>
                        <div className="font-mono text-xs text-emerald-300 select-all">
                          remote-agent install-system-service
                        </div>
                      </div>

                      <div className="rounded-lg border border-slate-800/80 bg-slate-950/60 p-2.5 space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[10px] text-slate-400">卸载系统服务（恢复普通用户模式）</span>
                          <button
                            type="button"
                            onClick={async () => {
                              try {
                                await navigator.clipboard.writeText('remote-agent uninstall-system-service');
                                setCopiedUacCmd('uninstall');
                                window.setTimeout(() => setCopiedUacCmd(''), 1800);
                              } catch {}
                            }}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 text-[10px] transition"
                          >
                            {copiedUacCmd === 'uninstall' ? (
                              <>
                                <Check className="w-3 h-3 text-emerald-400" />
                                <span className="text-emerald-300">已复制</span>
                              </>
                            ) : (
                              <>
                                <Copy className="w-3 h-3" />
                                <span>复制命令</span>
                              </>
                            )}
                          </button>
                        </div>
                        <div className="font-mono text-[11px] text-slate-300 select-all">
                          remote-agent uninstall-system-service
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </>
          ) : (
            /* Encrypted Credentials Tab */
            <div className="space-y-4">
              <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2.5 flex items-center gap-2.5 text-xs text-emerald-200">
                <Shield className="w-4 h-4 text-emerald-400 shrink-0" />
                <div>
                  <span className="font-semibold">AES-256-GCM 加密托管：</span>
                  <span className="text-emerald-200/85">
                    账密经由独立 Vault 密钥加密后存入你的 Cloudflare D1 数据库，用于网页 SSH / 网页 RDP / 原生 VNC 免密秒连及授权 AI Agent 调度。
                  </span>
                </div>
              </div>

              {credsLoading ? (
                <div className="py-10 flex items-center justify-center gap-2.5 text-xs text-slate-400">
                  <div className="w-4 h-4 rounded-full border-2 border-foreground border-t-transparent animate-spin" />
                  <span>正在解密云端凭据...</span>
                </div>
              ) : credsError ? (
                <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-center space-y-2.5">
                  <div className="text-xs text-rose-300">{credsError}</div>
                  <button
                    onClick={loadCredentials}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    重试读取
                  </button>
                </div>
              ) : (
                <>
                  {/* 3 Sub-tabs for SSH / RDP / VNC */}
                  <div className="grid grid-cols-3 gap-2">
                    {(
                      [
                        { id: 'ssh', label: 'SSH 凭据', saved: hasSsh, activeCls: 'border-emerald-500/60 bg-emerald-500/15 text-emerald-200' },
                        { id: 'rdp', label: 'RDP 凭据', saved: hasRdp, activeCls: 'border-border bg-secondary text-foreground/90' },
                        { id: 'vnc', label: 'VNC 凭据', saved: hasVnc, activeCls: 'border-border bg-secondary text-foreground/90' },
                      ] as const
                    ).map((item) => (
                      <button
                        key={item.id}
                        onClick={() => setCredSubTab(item.id)}
                        className={`flex items-center justify-between px-3 py-2 rounded-xl border text-xs font-medium transition ${
                          credSubTab === item.id
                            ? item.activeCls
                            : 'border-slate-800 bg-slate-900/60 text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        <span className="inline-flex items-center gap-1.5">
                          <Lock className="w-3.5 h-3.5" />
                          {item.label}
                        </span>
                        <span
                          className={`px-1.5 py-0.5 rounded text-[10px] ${
                            item.saved ? 'bg-emerald-500/20 text-emerald-300' : 'bg-slate-800 text-slate-500'
                          }`}
                        >
                          {item.saved ? '已存' : '未设'}
                        </span>
                      </button>
                    ))}
                  </div>

                  {/* SSH Form */}
                  {credSubTab === 'ssh' && (
                    <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4 space-y-3">
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                        <div className="sm:col-span-2">
                          <label className="block text-xs text-slate-300 mb-1">SSH 用户名</label>
                          <input
                            type="text"
                            value={sshUser}
                            onChange={(e) => setSshUser(e.target.value)}
                            placeholder="如 root / ubuntu / Administrator"
                            className="w-full rounded-xl bg-slate-950 border border-slate-700 px-3 py-2 text-xs text-white focus:border-emerald-500 focus:outline-none"
                          />
                        </div>
                        <div>
                          <label className="block text-xs text-slate-300 mb-1">SSH 端口</label>
                          <input
                            type="number"
                            value={sshPort}
                            onChange={(e) => setSshPort(parseInt(e.target.value, 10) || 22)}
                            className="w-full rounded-xl bg-slate-950 border border-slate-700 px-3 py-2 text-xs font-mono text-white focus:border-emerald-500 focus:outline-none"
                          />
                        </div>
                      </div>

                      <div>
                        <label className="block text-xs text-slate-300 mb-1">SSH 密码</label>
                        <div className="relative">
                          <input
                            type={showSshPass ? 'text' : 'password'}
                            value={sshPass}
                            onChange={(e) => setSshPass(e.target.value)}
                            placeholder="输入 SSH 登录密码（使用私钥时可留空）"
                            className="w-full rounded-xl bg-slate-950 border border-slate-700 px-3 py-2 pr-9 text-xs text-white focus:border-emerald-500 focus:outline-none"
                          />
                          <button
                            type="button"
                            onClick={() => setShowSshPass((v) => !v)}
                            className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200"
                          >
                            {showSshPass ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                          </button>
                        </div>
                      </div>

                      <div>
                        <label className="block text-xs text-slate-300 mb-1">私钥 Private Key（可选，PEM / OpenSSH 格式）</label>
                        <textarea
                          rows={3}
                          value={sshKey}
                          onChange={(e) => setSshKey(e.target.value)}
                          placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                          className="w-full rounded-xl bg-slate-950 border border-slate-700 px-3 py-2 text-xs font-mono text-slate-200 focus:border-emerald-500 focus:outline-none"
                        />
                      </div>

                      <div className="flex items-center justify-between pt-1">
                        <button
                          type="button"
                          disabled={clearingKind === 'ssh' || !hasSsh}
                          onClick={() => handleClearCreds('ssh')}
                          className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-rose-500/30 bg-rose-500/10 hover:bg-rose-500/20 disabled:opacity-40 text-rose-300 text-xs transition"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          {clearingKind === 'ssh' ? '清除中...' : '清除'}
                        </button>
                        <button
                          type="button"
                          disabled={savingKind === 'ssh'}
                          onClick={() => handleSaveCreds('ssh')}
                          className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-semibold transition"
                        >
                          <Save className="w-3.5 h-3.5" />
                          {savingKind === 'ssh' ? '加密保存中...' : '加密保存至 D1'}
                        </button>
                      </div>
                    </div>
                  )}

                  {/* RDP Form */}
                  {credSubTab === 'rdp' && (
                    <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4 space-y-3">
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <label className="block text-xs text-slate-300 mb-1">RDP 用户名</label>
                          <input
                            type="text"
                            value={rdpUser}
                            onChange={(e) => setRdpUser(e.target.value)}
                            placeholder="Windows 用户名或微软邮箱"
                            className="w-full rounded-xl bg-slate-950 border border-slate-700 px-3 py-2 text-xs text-white focus:border-foreground/40 focus:outline-none"
                          />
                        </div>
                        <div>
                          <label className="block text-xs text-slate-300 mb-1">RDP 登录密码</label>
                          <div className="relative">
                            <input
                              type={showRdpPass ? 'text' : 'password'}
                              value={rdpPass}
                              onChange={(e) => setRdpPass(e.target.value)}
                              placeholder="输入系统登录密码"
                              className="w-full rounded-xl bg-slate-950 border border-slate-700 px-3 py-2 pr-9 text-xs text-white focus:border-foreground/40 focus:outline-none"
                            />
                            <button
                              type="button"
                              onClick={() => setShowRdpPass((v) => !v)}
                              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200"
                            >
                              {showRdpPass ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                            </button>
                          </div>
                        </div>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <label className="block text-xs text-slate-300 mb-1">域 Domain（可选）</label>
                          <input
                            type="text"
                            value={rdpDomain}
                            onChange={(e) => setRdpDomain(e.target.value)}
                            placeholder="个人电脑通常留空"
                            className="w-full rounded-xl bg-slate-950 border border-slate-700 px-3 py-2 text-xs text-white focus:border-foreground/40 focus:outline-none"
                          />
                        </div>
                        <div>
                          <label className="block text-xs text-slate-300 mb-1">安全模式</label>
                          <select
                            value={rdpSecurity}
                            onChange={(e) => setRdpSecurity(e.target.value as RdpSecurity)}
                            className="w-full rounded-xl bg-slate-950 border border-slate-700 px-3 py-2 text-xs text-slate-200 focus:border-foreground/40 focus:outline-none"
                          >
                            <option value="any">自动协商 (any)</option>
                            <option value="nla">Windows NLA (nla)</option>
                            <option value="tls">TLS 加密 (tls)</option>
                            <option value="rdp">标准 RDP (rdp)</option>
                          </select>
                        </div>
                      </div>

                      <div className="flex items-center justify-between pt-1">
                        <button
                          type="button"
                          disabled={clearingKind === 'rdp' || !hasRdp}
                          onClick={() => handleClearCreds('rdp')}
                          className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-rose-500/30 bg-rose-500/10 hover:bg-rose-500/20 disabled:opacity-40 text-rose-300 text-xs transition"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          {clearingKind === 'rdp' ? '清除中...' : '清除'}
                        </button>
                        <button
                          type="button"
                          disabled={savingKind === 'rdp'}
                          onClick={() => handleSaveCreds('rdp')}
                          className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-primary hover:bg-primary disabled:opacity-50 text-primary-foreground text-xs font-semibold transition"
                        >
                          <Save className="w-3.5 h-3.5" />
                          {savingKind === 'rdp' ? '加密保存中...' : '加密保存至 D1'}
                        </button>
                      </div>
                    </div>
                  )}

                  {/* VNC Form */}
                  {credSubTab === 'vnc' && (
                    <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4 space-y-3">
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <label className="block text-xs text-slate-300 mb-1">VNC 用户名（macOS 屏幕共享需填写）</label>
                          <input
                            type="text"
                            value={vncUser}
                            onChange={(e) => setVncUser(e.target.value)}
                            placeholder="传统 VNC 仅密码时可留空"
                            className="w-full rounded-xl bg-slate-950 border border-slate-700 px-3 py-2 text-xs text-white focus:border-foreground/40 focus:outline-none"
                          />
                        </div>
                        <div>
                          <label className="block text-xs text-slate-300 mb-1">VNC 密码</label>
                          <div className="relative">
                            <input
                              type={showVncPass ? 'text' : 'password'}
                              value={vncPass}
                              onChange={(e) => setVncPass(e.target.value)}
                              placeholder="输入 VNC / 屏幕共享密码"
                              className="w-full rounded-xl bg-slate-950 border border-slate-700 px-3 py-2 pr-9 text-xs text-white focus:border-foreground/40 focus:outline-none"
                            />
                            <button
                              type="button"
                              onClick={() => setShowVncPass((v) => !v)}
                              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200"
                            >
                              {showVncPass ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                            </button>
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center justify-between pt-1">
                        <button
                          type="button"
                          disabled={clearingKind === 'vnc' || !hasVnc}
                          onClick={() => handleClearCreds('vnc')}
                          className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-rose-500/30 bg-rose-500/10 hover:bg-rose-500/20 disabled:opacity-40 text-rose-300 text-xs transition"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          {clearingKind === 'vnc' ? '清除中...' : '清除'}
                        </button>
                        <button
                          type="button"
                          disabled={savingKind === 'vnc'}
                          onClick={() => handleSaveCreds('vnc')}
                          className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-primary hover:bg-primary disabled:opacity-50 text-primary-foreground text-xs font-semibold transition"
                        >
                          <Save className="w-3.5 h-3.5" />
                          {savingKind === 'vnc' ? '加密保存中...' : '加密保存至 D1'}
                        </button>
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
};
