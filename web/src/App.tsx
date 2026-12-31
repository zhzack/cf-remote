import React, { Suspense, useEffect, useState, useCallback, useRef } from 'react';
import {
  Monitor,
  Shield,
  LogOut,
  History,
  Laptop,
  ArrowUpRight,
  Globe,
  Server,
  Lock,
  Terminal,
  Copy,
  Check,
  Network,
  Bot,
  LayoutGrid,
  FolderSync,
  Wrench,
  Eye,
  MousePointer2,
  Clock,
  AlertTriangle,
  RefreshCw,
} from 'lucide-react';
import { fetchApi } from './api';
import {
  AppShell,
  AppSwitcher,
  Badge,
  Button,
  Card,
  CardContent,
  PageHeader,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  toast as uiToast,
  type NavItem,
} from '@b1uegrey/ui';
import {
  AuditLogItem,
  ConnectTicketResponse,
  DeviceItem,
  PublicShareInfo,
  RDPTicketResponse,
  UserSession,
  VNCTicketResponse,
  WebRDPTicketResponse,
} from './types';
import { DeviceList } from './components/DeviceList';

const PairDeviceModal = React.lazy(() =>
  import('./components/PairDeviceModal').then((m) => ({ default: m.PairDeviceModal }))
);
const RemoteDesktop = React.lazy(() =>
  import('./components/RemoteDesktop').then((m) => ({ default: m.RemoteDesktop }))
);
const RemoteVNC = React.lazy(() =>
  import('./components/RemoteVNC').then((m) => ({ default: m.RemoteVNC }))
);
const RemoteRDP = React.lazy(() =>
  import('./components/RemoteRDP').then((m) => ({ default: m.RemoteRDP }))
);
const NativeRDPModal = React.lazy(() =>
  import('./components/NativeRDPModal').then((m) => ({ default: m.NativeRDPModal }))
);
const ServicesPanel = React.lazy(() =>
  import('./components/ServicesPanel').then((m) => ({ default: m.ServicesPanel }))
);
const RelayNodesPanel = React.lazy(() =>
  import('./components/RelayNodesPanel').then((m) => ({ default: m.RelayNodesPanel }))
);
const ForwardsPanel = React.lazy(() =>
  import('./components/ForwardsPanel').then((m) => ({ default: m.ForwardsPanel }))
);
const AgentSkillPanel = React.lazy(() =>
  import('./components/AgentSkillPanel').then((m) => ({ default: m.AgentSkillPanel }))
);
const MonitorWallPanel = React.lazy(() =>
  import('./components/MonitorWallPanel').then((m) => ({ default: m.MonitorWallPanel }))
);
const SyncPanel = React.lazy(() =>
  import('./components/SyncPanel').then((m) => ({ default: m.SyncPanel }))
);
const FleetOpsPanel = React.lazy(() =>
  import('./components/FleetOpsPanel').then((m) => ({ default: m.FleetOpsPanel }))
);
const ShareModal = React.lazy(() =>
  import('./components/ShareModal').then((m) => ({ default: m.ShareModal }))
);

const FullscreenFallback = (
  <div className="fixed inset-0 z-40 flex items-center justify-center bg-background text-muted-foreground gap-3 text-sm">
    <div className="w-5 h-5 rounded-full border-2 border-foreground border-t-transparent animate-spin" />
    <span>正在加载远程会话模块...</span>
  </div>
);

const PanelFallback = (
  <div className="rounded-xl border border-border bg-card p-12 flex items-center justify-center gap-3 text-xs text-muted-foreground">
    <div className="w-4 h-4 rounded-full border-2 border-foreground border-t-transparent animate-spin" />
    <span>正在加载面板...</span>
  </div>
);

function auditModeLabel(mode: string): string {
  if (mode === 'agent-api') return 'AI Agent 调度';
  if (mode === 'vnc' || mode.startsWith('native-vnc')) return '原生 VNC';
  if (mode === 'web-rdp') return '网页 RDP';
  if (mode === 'rdp' || mode.startsWith('native-rdp')) return '原生 RDP';
  if (mode === 'ssh') return 'SSH 密码终端';
  if (mode === 'terminal') return '远程终端';
  return '远程桌面';
}

interface SessionRouteTarget {
  deviceId: string;
  mode: 'full' | 'kvm' | 'terminal' | 'ssh' | 'vnc' | 'rdp';
  display: number;
  port: number;
}

function parseSessionRoute(): SessionRouteTarget | null {
  if (typeof window === 'undefined') return null;
  const params = new URLSearchParams(window.location.search);
  const pathMatch = window.location.pathname.match(/^\/session\/(desktop|full|kvm|vnc|rdp|ssh|terminal)\/([^/?#]+)/i);
  if (pathMatch) {
    const rawMode = pathMatch[1].toLowerCase();
    const mode: SessionRouteTarget['mode'] =
      rawMode === 'vnc'
        ? 'vnc'
        : rawMode === 'rdp'
        ? 'rdp'
        : rawMode === 'kvm'
        ? 'kvm'
        : rawMode === 'ssh'
        ? 'ssh'
        : rawMode === 'terminal'
        ? 'terminal'
        : 'full';
    const defaultPort = mode === 'rdp' ? 3389 : 5900;
    return {
      deviceId: decodeURIComponent(pathMatch[2]),
      mode,
      display: parseInt(params.get('display') || '0', 10) || 0,
      port: parseInt(params.get('port') || String(defaultPort), 10) || defaultPort,
    };
  }
  const autoId = params.get('auto_connect');
  if (autoId) {
    const rawMode = (params.get('mode') || 'full').toLowerCase();
    const mode: SessionRouteTarget['mode'] =
      rawMode === 'vnc'
        ? 'vnc'
        : rawMode === 'rdp'
        ? 'rdp'
        : rawMode === 'kvm'
        ? 'kvm'
        : rawMode === 'ssh'
        ? 'ssh'
        : rawMode === 'terminal'
        ? 'terminal'
        : 'full';
    const defaultPort = mode === 'rdp' ? 3389 : 5900;
    return {
      deviceId: autoId,
      mode,
      display: parseInt(params.get('display') || '0', 10) || 0,
      port: parseInt(params.get('port') || String(defaultPort), 10) || defaultPort,
    };
  }
  return null;
}

function detectDedicatedDeviceSlug(): string | null {
  if (typeof window === 'undefined') return null;
  const host = window.location.hostname.toLowerCase();
  const match = host.match(/^r-([a-z0-9-]+)\./);
  if (match) return match[1];
  const pathMatch = window.location.pathname.match(/^\/r\/([a-z0-9-]+)/);
  if (pathMatch) return pathMatch[1];
  return null;
}

function detectPublicShareToken(): string | null {
  if (typeof window === 'undefined') return null;
  const m = window.location.pathname.match(/^\/share\/([^/?#]+)/);
  return m ? decodeURIComponent(m[1]) : null;
}

interface GuestTicketResponse extends ConnectTicketResponse {
  permission: 'view' | 'control';
  expires_at: number;
}

export default function App() {
  const [user, setUser] = useState<UserSession | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [ssoUrl, setSsoUrl] = useState('https://auth.b1uegrey.xyz');
  const [isLocalDev, setIsLocalDev] = useState(false);

  const [tab, setTab] = useState<
    'devices' | 'wall' | 'sync' | 'ops' | 'forwards' | 'services' | 'relays' | 'agent' | 'audit'
  >('devices');
  const [selectedServiceDeviceId, setSelectedServiceDeviceId] = useState<string>('');
  const [shareModalOpen, setShareModalOpen] = useState(false);
  const [shareModalDevice, setShareModalDevice] = useState<DeviceItem | null>(null);
  const [shareRefreshSignal, setShareRefreshSignal] = useState(0);

  // Public temporary guest share route (/share/:token) — handled BEFORE SSO login gate!
  const publicShareToken = detectPublicShareToken();
  const [publicShareInfo, setPublicShareInfo] = useState<PublicShareInfo | null>(null);
  const [publicShareLoading, setPublicShareLoading] = useState<boolean>(Boolean(publicShareToken));
  const [publicShareError, setPublicShareError] = useState<string>('');
  const [guestConnecting, setGuestConnecting] = useState<boolean>(false);
  const [guestTicket, setGuestTicket] = useState<GuestTicketResponse | null>(null);
  const [devices, setDevices] = useState<DeviceItem[]>([]);
  const [latestVersion, setLatestVersion] = useState('');
  const [relayOk, setRelayOk] = useState(false);
  const [activeRelayName, setActiveRelayName] = useState('');
  const [isFallbackDO, setIsFallbackDO] = useState(false);
  const [loadingDevices, setLoadingDevices] = useState(false);
  const [auditLogs, setAuditLogs] = useState<AuditLogItem[]>([]);
  const [pairOpen, setPairOpen] = useState(false);
  const [activeTicket, setActiveTicket] = useState<ConnectTicketResponse | null>(null);
  const [activeTicketInputOnly, setActiveTicketInputOnly] = useState<boolean>(
    () => parseSessionRoute()?.mode === 'kvm'
  );
  const [activeVNCTicket, setActiveVNCTicket] = useState<VNCTicketResponse | null>(null);
  const [activeWebRDPTicket, setActiveWebRDPTicket] = useState<WebRDPTicketResponse | null>(null);
  const [activeRDPTicket, setActiveRDPTicket] = useState<RDPTicketResponse | null>(null);
  const [initialDisplay, setInitialDisplay] = useState<number>(() => parseSessionRoute()?.display || 0);
  const [sessionRoute, setSessionRoute] = useState<SessionRouteTarget | null>(() => parseSessionRoute());
  const [sessionError, setSessionError] = useState<string>('');
  const [toast, setToast] = useState('');
  const toastTimerRef = useRef<number | null>(null);
  const pushUpdateTimersRef = useRef<number[]>([]);

  // Dedicated r-<slug>.b1uegrey.xyz portal state
  const dedicatedSlug = detectDedicatedDeviceSlug();
  const [dedicatedDevice, setDedicatedDevice] = useState<any>(null);
  const [copiedSshCfg, setCopiedSshCfg] = useState(false);

  const showToast = useCallback((msg: string) => {
    if (msg.includes('失败') || msg.includes('错误')) {
      uiToast.error(msg);
    } else {
      uiToast(msg);
    }
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      for (const id of pushUpdateTimersRef.current) {
        window.clearTimeout(id);
      }
      pushUpdateTimersRef.current = [];
    };
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const ssoToken = params.get('sso_token');
    if (ssoToken) {
      sessionStorage.setItem('sso_token', ssoToken);
      try {
        localStorage.setItem('cf_remote_sso_token', ssoToken);
      } catch {}
      params.delete('sso_token');
      const nextUrl = window.location.pathname + (params.toString() ? '?' + params.toString() : '');
      window.history.replaceState({}, '', nextUrl);
    }
  }, []);

  const checkAuth = useCallback(async () => {
    setAuthLoading(true);
    try {
      const status = await fetchApi<{ isLocal: boolean; ssoAuthUrl: string }>('/api/auth/status');
      setIsLocalDev(status.isLocal);
      setSsoUrl(status.ssoAuthUrl);
      const me = await fetchApi<{ user: UserSession }>('/api/auth/me');
      setUser(me.user);
    } catch {
      setUser(null);
    } finally {
      setAuthLoading(false);
    }
  }, []);

  const loadPublicShare = useCallback(async (token: string) => {
    setPublicShareLoading(true);
    setPublicShareError('');
    try {
      const res = await fetch(`/api/shares/public/${encodeURIComponent(token)}`);
      const data = (await res.json().catch(() => null)) as (PublicShareInfo & { error?: string }) | null;
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || '访客链接无效、已过期或已被吊销');
      }
      setPublicShareInfo(data);
    } catch (e: any) {
      setPublicShareInfo(null);
      setPublicShareError(e?.message || '无法加载分享信息');
    } finally {
      setPublicShareLoading(false);
    }
  }, []);

  useEffect(() => {
    if (publicShareToken) {
      loadPublicShare(publicShareToken);
      setAuthLoading(false);
      return;
    }
    checkAuth();
    const onUnauth = () => setUser(null);
    window.addEventListener('auth:unauthorized', onUnauth);
    return () => window.removeEventListener('auth:unauthorized', onUnauth);
  }, [publicShareToken, loadPublicShare, checkAuth]);

  const handleGuestConnect = async () => {
    if (!publicShareToken) return;
    setGuestConnecting(true);
    setPublicShareError('');
    try {
      const res = await fetch(`/api/shares/public/${encodeURIComponent(publicShareToken)}/connect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = (await res.json().catch(() => null)) as (GuestTicketResponse & { error?: string }) | null;
      if (!res.ok || !data?.session_id) {
        throw new Error(data?.error || '建立访客远程通道失败');
      }
      setGuestTicket(data);
    } catch (e: any) {
      setPublicShareError(e?.message || '连接失败');
    } finally {
      setGuestConnecting(false);
    }
  };

  const loadDevices = useCallback(async () => {
    if (!user) return;
    setLoadingDevices(true);
    try {
      const res = await fetchApi<{
        devices: DeviceItem[];
        relay_ok: boolean;
        active_relay_name: string;
        is_fallback_do: boolean;
      }>('/api/devices');
      setDevices(res.devices || []);
      setRelayOk(Boolean(res.relay_ok));
      setActiveRelayName(res.active_relay_name || '');
      setIsFallbackDO(Boolean(res.is_fallback_do));
    } catch (e: any) {
      showToast(e.message || '加载设备列表失败');
    } finally {
      setLoadingDevices(false);
    }
  }, [user]);

  useEffect(() => {
    if (!user) return;
    // Dedicated session tab (/session/*): do not fetch dashboard device list in background
    if (sessionRoute) return;
    if (dedicatedSlug) {
      fetchApi<{ device: any }>(`/api/devices/by-slug/${encodeURIComponent(dedicatedSlug)}`)
        .then((r) => setDedicatedDevice(r.device))
        .catch((e) => showToast(e.message));
      return;
    }
    loadDevices();
    fetchApi<{ version?: string }>('/api/devices/latest-version')
      .then((r) => {
        if (r?.version) setLatestVersion(r.version);
      })
      .catch(() => {});
    const timer = window.setInterval(loadDevices, 12000);
    return () => window.clearInterval(timer);
  }, [user, dedicatedSlug, sessionRoute, loadDevices]);

  useEffect(() => {
    if (user && tab === 'audit') {
      fetchApi<{ logs: AuditLogItem[] }>('/api/devices/audit')
        .then((r) => setAuditLogs(r.logs || []))
        .catch(() => {});
    }
  }, [user, tab]);

  const handleLocalLogin = async () => {
    try {
      const res = await fetchApi<{ user: UserSession; token: string }>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ username: 'admin', nickname: '本地管理员' }),
      });
      if (res.token) sessionStorage.setItem('sso_token', res.token);
      setUser(res.user);
    } catch (e: any) {
      showToast(e.message || '登录失败');
    }
  };

  const handleLogout = async () => {
    await fetchApi('/api/auth/logout', { method: 'POST' }).catch(() => {});
    sessionStorage.removeItem('sso_token');
    try {
      localStorage.removeItem('cf_remote_sso_token');
    } catch {}
    setUser(null);
  };

  // Direct session tab connection (/session/desktop|vnc|rdp|ssh|terminal/:deviceId) — zero homepage flash!
  const startSessionRoute = useCallback(
    async (target: SessionRouteTarget) => {
      setSessionError('');
      // Normalize legacy ?auto_connect=... URL to clean /session/<mode>/<id>
      const modePath = target.mode === 'full' ? 'desktop' : target.mode;
      const cleanUrl = new URL(`/session/${modePath}/${encodeURIComponent(target.deviceId)}`, window.location.origin);
      if (target.mode === 'full' && target.display > 0) cleanUrl.searchParams.set('display', String(target.display));
      if (target.mode === 'vnc' && target.port !== 5900) cleanUrl.searchParams.set('port', String(target.port));
      if (target.mode === 'rdp' && target.port !== 3389) cleanUrl.searchParams.set('port', String(target.port));
      if (window.location.pathname + window.location.search !== cleanUrl.pathname + cleanUrl.search) {
        window.history.replaceState({}, '', cleanUrl.pathname + cleanUrl.search);
      }

      if (target.mode === 'vnc') {
        try {
          const ticket = await fetchApi<VNCTicketResponse>(`/api/devices/${target.deviceId}/vnc-ticket`, {
            method: 'POST',
            body: JSON.stringify({ port: target.port }),
          });
          setActiveVNCTicket(ticket);
        } catch (e: any) {
          setSessionError(e.message || '建立原生 VNC 通道失败');
        }
      } else if (target.mode === 'rdp') {
        try {
          const ticket = await fetchApi<WebRDPTicketResponse>(`/api/devices/${target.deviceId}/web-rdp-ticket`, {
            method: 'POST',
            body: JSON.stringify({ port: target.port }),
          });
          setActiveWebRDPTicket(ticket);
        } catch (e: any) {
          setSessionError(e.message || '建立网页 RDP 通道失败');
        }
      } else {
        try {
          setInitialDisplay(target.display);
          const isKvm = target.mode === 'kvm';
          setActiveTicketInputOnly(isKvm);
          const ticket = await fetchApi<ConnectTicketResponse>(`/api/devices/${target.deviceId}/connect`, {
            method: 'POST',
            body: JSON.stringify({ mode: isKvm ? 'full' : target.mode }),
          });
          setActiveTicket(ticket);
        } catch (e: any) {
          setSessionError(e.message || '建立远程会话失败');
        }
      }
    },
    []
  );

  useEffect(() => {
    if (!user || !sessionRoute || activeTicket || activeVNCTicket || activeWebRDPTicket) return;
    startSessionRoute(sessionRoute);
  }, [user, sessionRoute, activeTicket, activeVNCTicket, activeWebRDPTicket, startSessionRoute]);

  // Update browser tab title to active remote device
  useEffect(() => {
    if (activeTicket) {
      const modeLabel =
        activeTicketInputOnly
          ? '纯键鼠 KVM'
          : activeTicket.mode === 'ssh'
          ? 'SSH'
          : activeTicket.mode === 'terminal'
          ? '终端'
          : '桌面';
      document.title = `${activeTicket.device.name} · ${modeLabel} - cf-remote`;
    } else if (activeVNCTicket) {
      document.title = `${activeVNCTicket.device.name} · 原生VNC - cf-remote`;
    } else if (activeWebRDPTicket) {
      document.title = `${activeWebRDPTicket.device.name} · 网页RDP - cf-remote`;
    } else if (sessionRoute) {
      const modeLabel =
        sessionRoute.mode === 'vnc'
          ? '原生VNC'
          : sessionRoute.mode === 'rdp'
          ? '网页RDP'
          : sessionRoute.mode === 'kvm'
          ? '纯键鼠 KVM'
          : sessionRoute.mode === 'ssh'
          ? 'SSH'
          : sessionRoute.mode === 'terminal'
          ? '终端'
          : '桌面';
      document.title = `正在连接 ${modeLabel} - cf-remote`;
    } else {
      document.title = 'cf-remote · 跨平台远程控制';
    }
  }, [activeTicket, activeTicketInputOnly, activeVNCTicket, activeWebRDPTicket, sessionRoute]);

  // Open remote control session directly on clean /session/<mode>/<id> route in a new browser tab
  const openSessionInNewTab = (
    device: { id: string },
    mode: 'full' | 'kvm' | 'terminal' | 'ssh' | 'vnc' | 'rdp',
    port?: number
  ) => {
    const modePath = mode === 'full' ? 'desktop' : mode;
    const url = new URL(`/session/${modePath}/${encodeURIComponent(device.id)}`, window.location.origin);
    if (mode === 'vnc' && port && port !== 5900) url.searchParams.set('port', String(port));
    if (mode === 'rdp' && port && port !== 3389) url.searchParams.set('port', String(port));
    const win = window.open(url.toString(), '_blank');
    if (win) {
      win.focus();
    } else {
      // Fallback if popup blocker prevents new tab
      if (mode === 'vnc') handleConnectVNC(device, port || 5900);
      else if (mode === 'rdp') handleConnectWebRDP(device, port || 3389);
      else if (mode === 'kvm') handleConnect(device, 'full', undefined, true);
      else handleConnect(device, mode);
    }
  };

  const handleConnect = async (
    device: { id: string },
    mode: 'full' | 'terminal' | 'ssh',
    displayIdx?: number,
    inputOnly = false
  ) => {
    try {
      if (displayIdx !== undefined) setInitialDisplay(displayIdx);
      else if (mode !== 'full') setInitialDisplay(0);
      setActiveTicketInputOnly(inputOnly);
      const ticket = await fetchApi<ConnectTicketResponse>(`/api/devices/${device.id}/connect`, {
        method: 'POST',
        body: JSON.stringify({ mode }),
      });
      setActiveTicket(ticket);
    } catch (e: any) {
      showToast(e.message || '建立会话失败');
    }
  };

  const handleConnectVNC = async (device: { id: string }, port = 5900) => {
    try {
      const ticket = await fetchApi<VNCTicketResponse>(`/api/devices/${device.id}/vnc-ticket`, {
        method: 'POST',
        body: JSON.stringify({ port }),
      });
      setActiveVNCTicket(ticket);
    } catch (e: any) {
      showToast(e.message || '建立原生 VNC 通道失败');
    }
  };

  const handleConnectWebRDP = async (device: { id: string }, port = 3389) => {
    try {
      const ticket = await fetchApi<WebRDPTicketResponse>(`/api/devices/${device.id}/web-rdp-ticket`, {
        method: 'POST',
        body: JSON.stringify({ port }),
      });
      setActiveWebRDPTicket(ticket);
    } catch (e: any) {
      showToast(e.message || '建立网页 RDP 通道失败');
    }
  };

  const handleConnectRDP = async (device: { id: string }, port = 3389) => {
    try {
      const ticket = await fetchApi<RDPTicketResponse>(`/api/devices/${device.id}/rdp-ticket`, {
        method: 'POST',
        body: JSON.stringify({ port }),
      });
      setActiveRDPTicket(ticket);
      // Automatically trigger cfremote://rdp?... to launch native mstsc.exe on Windows in 1 click
      if (ticket.cfremote_uri) {
        window.location.href = ticket.cfremote_uri;
      }
    } catch (e: any) {
      showToast(e.message || '建立原生 RDP 隧道失败');
    }
  };

  const handleUpdateDevice = async (
    id: string,
    patch: { name?: string; slug?: string; group_name?: string; remark?: string; ssh_port?: number }
  ) => {
    await fetchApi(`/api/devices/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
    await loadDevices();
    showToast('设备信息已更新');
  };

  const handlePushUpdate = async (deviceId?: string) => {
    try {
      showToast('正在同步最新安装包并推送 OTA 更新...');
      const res = await fetchApi<{
        ok: boolean;
        count: number;
        target_version: string;
        synced_ecs?: boolean;
      }>('/api/devices/push-update', {
        method: 'POST',
        body: JSON.stringify(deviceId ? { device_id: deviceId } : {}),
      });
      showToast(
        `${res.synced_ecs ? '已自动同步 ECS 最新缓存，并' : '已'}向 ${res.count} 台在线设备推送 v${res.target_version}（空闲设备约 5 秒内自动更新，使用中的设备将在空闲后自动更新）`
      );
      for (const id of pushUpdateTimersRef.current) {
        window.clearTimeout(id);
      }
      pushUpdateTimersRef.current = [
        window.setTimeout(() => loadDevices(), 6000),
        window.setTimeout(() => loadDevices(), 14000),
        window.setTimeout(() => loadDevices(), 24000),
      ];
    } catch (e: any) {
      showToast(e.message || '推送更新失败');
    }
  };

  const handleDeleteDevice = async (id: string) => {
    await fetchApi(`/api/devices/${id}`, { method: 'DELETE' });
    await loadDevices();
    showToast('设备已移除');
  };

  const handleWakeDevice = async (device: DeviceItem) => {
    try {
      const res = await fetchApi<{
        ok: boolean;
        helper_device_name?: string;
        mac?: string;
        sent_targets?: string[];
      }>(`/api/fleet/wol/${encodeURIComponent(device.id)}`, {
        method: 'POST',
        body: JSON.stringify({ mac: device.mac_addresses?.[0] }),
      });
      showToast(
        `已通过「${res.helper_device_name || '局域网节点'}」向 ${res.mac || device.name} 发送 WoL 魔术包`
      );
    } catch (e: any) {
      showToast(e?.message || '发送 WoL 唤醒包失败');
    }
  };

  const handlePowerAction = async (
    device: DeviceItem,
    action: 'lock' | 'sleep' | 'reboot' | 'shutdown'
  ) => {
    const labelMap: Record<typeof action, string> = {
      lock: '锁屏',
      sleep: '休眠',
      reboot: '重启',
      shutdown: '关机',
    };
    try {
      await fetchApi<{ ok: boolean; action: string }>(
        `/api/fleet/power/${encodeURIComponent(device.id)}`,
        {
          method: 'POST',
          body: JSON.stringify({ action, confirm: true }),
        }
      );
      showToast(`已向「${device.name}」发送【${labelMap[action]}】指令`);
    } catch (e: any) {
      showToast(e?.message || `执行${labelMap[action]}失败`);
    }
  };

  const openShareModal = (device?: DeviceItem | null) => {
    setShareModalDevice(device || null);
    setShareModalOpen(true);
  };

  // Public Guest Share Route (/share/:token) — rendered BEFORE SSO login gate!
  if (publicShareToken) {
    if (guestTicket) {
      return (
        <Suspense fallback={FullscreenFallback}>
          <RemoteDesktop
            ticket={guestTicket}
            readOnly={guestTicket.permission === 'view'}
            guestBanner={{
              label: publicShareInfo?.label,
              expiresAt: guestTicket.expires_at || publicShareInfo?.expires_at || Date.now() + 1800_000,
            }}
            onExit={() => {
              setGuestTicket(null);
              loadPublicShare(publicShareToken);
            }}
          />
        </Suspense>
      );
    }

    const remainMin = publicShareInfo
      ? Math.max(0, Math.ceil((publicShareInfo.expires_at - Date.now()) / 60000))
      : 0;
    const isExpired = Boolean(publicShareInfo && publicShareInfo.expires_at <= Date.now());

    return (
      <div className="min-h-screen flex items-center justify-center bg-background p-4 text-slate-100">
        <div className="w-full max-w-md rounded-2xl border border-slate-800 bg-card p-6 shadow-2xl space-y-5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <div className="w-10 h-10 rounded-xl bg-secondary border border-border text-foreground/90 flex items-center justify-center">
                <Monitor className="w-5 h-5" />
              </div>
              <div>
                <div className="text-sm font-bold text-white">CF-Remote 临时访客通道</div>
                <div className="text-[11px] text-slate-400">端到端加密 · 免账号临时访问</div>
              </div>
            </div>
            <button
              onClick={() => loadPublicShare(publicShareToken)}
              disabled={publicShareLoading}
              className="p-2 rounded-lg border border-slate-800 bg-slate-900 hover:bg-slate-800 text-slate-300"
              title="刷新状态"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${publicShareLoading ? 'animate-spin' : ''}`} />
            </button>
          </div>

          {publicShareLoading ? (
            <div className="py-10 flex flex-col items-center gap-3 text-xs text-slate-400">
              <div className="w-6 h-6 rounded-full border-2 border-foreground border-t-transparent animate-spin" />
              <span>正在校验访客邀请链接...</span>
            </div>
          ) : publicShareError && !publicShareInfo ? (
            <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 p-5 text-center space-y-2">
              <AlertTriangle className="w-7 h-7 text-rose-400 mx-auto" />
              <div className="text-sm font-semibold text-rose-200">链接不可用</div>
              <div className="text-xs text-rose-300/90">{publicShareError}</div>
            </div>
          ) : publicShareInfo ? (
            <div className="space-y-4">
              <div className="rounded-xl border border-slate-800 bg-slate-950/75 p-4 space-y-3 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-base font-bold text-white">{publicShareInfo.device_name}</div>
                    <div className="text-[11px] text-slate-400 mt-0.5">
                      系统：{publicShareInfo.device_os || '未知'}
                      {publicShareInfo.label ? ` · ${publicShareInfo.label}` : ''}
                    </div>
                  </div>
                  <span
                    className={`px-2.5 py-1 rounded-full text-[11px] font-medium border ${
                      publicShareInfo.online
                        ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                        : 'border-slate-700 bg-slate-800 text-slate-400'
                    }`}
                  >
                    {publicShareInfo.online ? '在线' : '离线'}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-800/80">
                  {publicShareInfo.permission === 'control' ? (
                    <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border border-amber-500/40 bg-amber-500/15 text-amber-300 text-[11px]">
                      <MousePointer2 className="w-3 h-3" />
                      允许键鼠控制
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border border-border bg-secondary text-foreground/90 text-[11px]">
                      <Eye className="w-3 h-3" />
                      仅观看 (只读模式)
                    </span>
                  )}
                  <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border border-slate-700 bg-slate-900 text-slate-300 text-[11px]">
                    <Clock className="w-3 h-3 text-slate-400" />
                    {isExpired ? '已过期' : `剩余约 ${remainMin} 分钟`}
                  </span>
                </div>
              </div>

              {publicShareError && (
                <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                  {publicShareError}
                </div>
              )}

              <button
                onClick={handleGuestConnect}
                disabled={guestConnecting || !publicShareInfo.online || isExpired}
                className="w-full inline-flex items-center justify-center gap-2 py-3 px-4 rounded-xl bg-primary hover:bg-primary disabled:opacity-40 text-primary-foreground text-sm font-semibold shadow-lg shadow-sm transition"
              >
                {guestConnecting ? (
                  <>
                    <RefreshCw className="w-4 h-4 animate-spin" />
                    正在建立安全通道...
                  </>
                ) : !publicShareInfo.online ? (
                  '目标设备当前离线'
                ) : isExpired ? (
                  '链接已过期'
                ) : (
                  <>
                    <Monitor className="w-4 h-4" />
                    进入远程画面
                  </>
                )}
              </button>
            </div>
          ) : null}
        </div>
      </div>
    );
  }

  if (authLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background text-muted-foreground gap-3">
        <div className="w-4 h-4 rounded-full border-2 border-foreground border-t-transparent animate-spin" />
        <span className="text-xs">正在验证身份...</span>
      </div>
    );
  }

  if (!user) {
    const loginRedirect = `${ssoUrl}?redirect=${encodeURIComponent(window.location.href)}`;
    return (
      <div className="relative min-h-screen flex flex-col items-center justify-center bg-background bg-grid-subtle p-4">
        <div className="pointer-events-none fixed inset-0 bg-[radial-gradient(circle_at_center,transparent_0%,hsl(var(--background))_72%)]" />
        <div className="relative z-10 w-full max-w-[380px] space-y-6">
          <div className="flex flex-col items-center text-center space-y-2.5">
            <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-primary text-primary-foreground shadow-sm">
              <Monitor className="h-5 w-5" />
            </div>
            <div className="space-y-1">
              <h1 className="text-xl font-semibold tracking-[-0.025em] text-foreground">
                CF-Remote
              </h1>
              <p className="text-xs text-muted-foreground">
                跨平台 WebRTC 远程桌面 · 专属 SSH · 内网服务映射
              </p>
            </div>
          </div>

          <Card className="border-border bg-card/95 backdrop-blur-md shadow-2xl">
            <CardContent className="p-6 space-y-3">
              <Button asChild className="w-full h-9">
                <a href={loginRedirect}>
                  前往统一认证中心登录
                  <ArrowUpRight className="w-3.5 h-3.5" />
                </a>
              </Button>

              {isLocalDev && (
                <Button variant="outline" onClick={handleLocalLogin} className="w-full h-9">
                  本地开发一键登录 (admin)
                </Button>
              )}
            </CardContent>
          </Card>

          <p className="text-center text-[11px] font-mono text-muted-foreground/80">
            remote.b1uegrey.xyz · Edge Remote Gateway
          </p>
        </div>
      </div>
    );
  }

  // Direct session route view (/session/desktop|vnc|rdp|ssh|terminal/:deviceId) — never flashes homepage!
  if (sessionRoute) {
    const exitSession = () => {
      setActiveTicket(null);
      setActiveVNCTicket(null);
      setActiveWebRDPTicket(null);
      setInitialDisplay(0);
      window.close();
      // Fallback if browser blocks window.close() (e.g., user typed URL directly)
      setSessionRoute(null);
      window.history.replaceState({}, '', '/');
    };

    if (activeTicket) {
      return (
        <Suspense fallback={FullscreenFallback}>
          <RemoteDesktop
            ticket={activeTicket}
            initialDisplay={initialDisplay}
            initialInputOnly={activeTicketInputOnly}
            onExit={exitSession}
          />
        </Suspense>
      );
    }
    if (activeVNCTicket) {
      return (
        <Suspense fallback={FullscreenFallback}>
          <RemoteVNC
            ticket={activeVNCTicket}
            onChangePort={(port) => handleConnectVNC(activeVNCTicket.device, port)}
            onExit={exitSession}
          />
        </Suspense>
      );
    }
    if (activeWebRDPTicket) {
      return (
        <Suspense fallback={FullscreenFallback}>
          <RemoteRDP
            ticket={activeWebRDPTicket}
            onChangePort={(port) => handleConnectWebRDP(activeWebRDPTicket.device, port)}
            onExit={exitSession}
          />
        </Suspense>
      );
    }

    const modeTitle =
      sessionRoute.mode === 'vnc'
        ? '系统原生 VNC'
        : sessionRoute.mode === 'rdp'
        ? '网页 RDP'
        : sessionRoute.mode === 'kvm'
        ? '纯键鼠 KVM'
        : sessionRoute.mode === 'ssh'
        ? 'SSH 密码终端'
        : sessionRoute.mode === 'terminal'
        ? '远程终端'
        : '远程桌面';

    return (
      <div className="min-h-screen flex flex-col items-center justify-center bg-background text-slate-200 p-4 gap-4">
        {!sessionError ? (
          <>
            <div className="w-9 h-9 rounded-full border-2 border-foreground border-t-transparent animate-spin" />
            <div className="text-sm font-medium">正在直接建立 {modeTitle} 安全通道...</div>
            <div className="text-xs text-slate-500 font-mono">{sessionRoute.deviceId}</div>
          </>
        ) : (
          <div className="max-w-sm w-full rounded-2xl border border-rose-500/40 bg-card p-6 text-center space-y-4">
            <div className="text-sm font-semibold text-rose-300">连接失败</div>
            <div className="text-xs text-slate-300">{sessionError}</div>
            <div className="flex items-center justify-center gap-2 pt-1">
              <button
                onClick={() => startSessionRoute(sessionRoute)}
                className="px-4 py-2 rounded-xl bg-primary hover:bg-primary/90 text-primary-foreground text-xs font-medium transition"
              >
                重试连接
              </button>
              <button
                onClick={() => {
                  setSessionRoute(null);
                  setSessionError('');
                  window.history.replaceState({}, '', '/');
                }}
                className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs transition"
              >
                返回控制台
              </button>
            </div>
          </div>
        )}
      </div>
    );
  }

  // Dedicated Device Portal view when visited via https://r-<slug>.b1uegrey.xyz
  if (dedicatedSlug && !activeTicket && !activeVNCTicket && !activeWebRDPTicket) {
    const sshCfgSnippet = `Host r-*.b1uegrey.xyz\n  ProxyCommand remote-agent ssh-proxy %h %p`;
    return (
      <div className="min-h-screen flex items-center justify-center bg-background p-4">
        <div className="w-full max-w-lg rounded-2xl border border-slate-800 bg-card p-6 shadow-2xl space-y-5">
          <div className="flex items-center justify-between">
            <div>
              <div className="text-xs font-mono text-foreground/90">r-{dedicatedSlug}.b1uegrey.xyz</div>
              <h2 className="text-lg font-bold text-white mt-0.5">
                {dedicatedDevice ? dedicatedDevice.name : '正在加载设备...'}
              </h2>
            </div>
            {dedicatedDevice && (
              <span
                className={`px-2.5 py-1 rounded-full text-xs ${
                  dedicatedDevice.online ? 'bg-emerald-500/15 text-emerald-300' : 'bg-slate-800 text-slate-400'
                }`}
              >
                {dedicatedDevice.online ? '在线' : '离线'}
              </span>
            )}
          </div>

          {dedicatedDevice && (
            <>
              <div className="grid grid-cols-2 gap-2.5">
                {dedicatedDevice.has_rdp && (
                  <button
                    disabled={!dedicatedDevice.online}
                    onClick={() => handleConnectWebRDP(dedicatedDevice, 3389)}
                    className="inline-flex items-center justify-center gap-1.5 py-3 rounded-xl bg-primary hover:bg-primary disabled:opacity-40 text-primary-foreground text-xs font-semibold transition"
                  >
                    <Monitor className="w-4 h-4" />
                    网页 RDP
                  </button>
                )}
                {dedicatedDevice.has_vnc && (
                  <button
                    disabled={!dedicatedDevice.online}
                    onClick={() => handleConnectVNC(dedicatedDevice, 5900)}
                    className="inline-flex items-center justify-center gap-1.5 py-3 rounded-xl bg-primary hover:bg-primary disabled:opacity-40 text-primary-foreground text-xs font-semibold transition"
                  >
                    <Monitor className="w-4 h-4" />
                    网页原生 VNC
                  </button>
                )}
                <button
                  disabled={!dedicatedDevice.online}
                  onClick={() => handleConnect(dedicatedDevice, 'ssh')}
                  className="inline-flex items-center justify-center gap-1.5 py-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white text-xs font-semibold transition"
                >
                  <Lock className="w-4 h-4" />
                  网页 SSH 密码终端
                </button>
                <button
                  disabled={!dedicatedDevice.online}
                  onClick={() => handleConnect(dedicatedDevice, 'terminal')}
                  className="inline-flex items-center justify-center gap-1.5 py-3 rounded-xl bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-100 text-xs font-semibold border border-slate-700 transition"
                >
                  <Terminal className="w-4 h-4" />
                  免密本地终端
                </button>
                {dedicatedDevice.has_display && (
                  <button
                    disabled={!dedicatedDevice.online}
                    onClick={() => handleConnect(dedicatedDevice, 'full')}
                    className="inline-flex items-center justify-center gap-1.5 py-3 rounded-xl bg-primary hover:bg-primary disabled:opacity-40 text-primary-foreground text-xs font-semibold transition"
                  >
                    <Monitor className="w-4 h-4" />
                    WebRTC 桌面
                  </button>
                )}
              </div>

              <div className="rounded-xl border border-slate-800 bg-slate-950/80 p-3.5 space-y-2">
                <div className="flex items-center justify-between text-xs text-slate-300">
                  <span>本机命令行 / VS Code Remote-SSH 直连（同局域网自动走内网满速）</span>
                  <button
                    onClick={async () => {
                      await navigator.clipboard.writeText(sshCfgSnippet);
                      setCopiedSshCfg(true);
                      setTimeout(() => setCopiedSshCfg(false), 1800);
                    }}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-[11px]"
                  >
                    {copiedSshCfg ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                    复制 ~/.ssh/config
                  </button>
                </div>
                <pre className="text-[11px] font-mono text-emerald-300 whitespace-pre-wrap">{sshCfgSnippet}</pre>
                <div className="text-[11px] font-mono text-slate-400">
                  配置一次后，任意终端直接运行：<code className="text-foreground/90">ssh root@r-{dedicatedSlug}.b1uegrey.xyz</code>
                </div>
              </div>
            </>
          )}

          <div className="text-center">
            <a href="https://remote.b1uegrey.xyz" className="text-xs text-slate-400 hover:text-foreground/90 transition">
              前往完整控制台 → remote.b1uegrey.xyz
            </a>
          </div>
        </div>
      </div>
    );
  }

  const onlineCount = devices.filter((d) => d.online).length;
  const navItems: NavItem[] = [
    {
      id: 'devices',
      label: '设备管理',
      icon: Laptop,
      badge: devices.length > 0 ? `${onlineCount}/${devices.length}` : undefined,
      group: '设备与监控',
    },
    { id: 'wall', label: '监控墙', icon: LayoutGrid, group: '设备与监控' },
    { id: 'forwards', label: '端口穿透 (FRP)', icon: Network, group: '网络与通道' },
    { id: 'services', label: '子服务域名', icon: Globe, group: '网络与通道' },
    { id: 'sync', label: '文件同步', icon: FolderSync, group: '网络与通道' },
    { id: 'ops', label: '运维中心', icon: Wrench, group: '运维与治理' },
    { id: 'relays', label: '中继与设置', icon: Server, group: '运维与治理' },
    { id: 'agent', label: 'AI Agent', icon: Bot, group: '运维与治理' },
    { id: 'audit', label: '连接审计', icon: History, group: '运维与治理' },
  ];

  const brand = (
    <div className="flex items-center gap-2.5 min-w-0">
      <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-primary text-primary-foreground">
        <Monitor className="h-4 w-4" />
      </div>
      <div className="min-w-0">
        <div className="text-[13px] font-semibold tracking-[-0.015em] text-foreground truncate">
          CF-Remote
        </div>
        <div className="text-[10px] font-mono text-muted-foreground truncate">
          remote.b1uegrey.xyz
        </div>
      </div>
    </div>
  );

  const sidebarFooter = (
    <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background/70 px-2.5 py-2">
      <div className="flex items-center gap-2.5 min-w-0">
        <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-secondary text-xs font-semibold text-foreground border border-border">
          {(user.nickname || user.username || 'U')[0].toUpperCase()}
        </div>
        <div className="min-w-0">
          <div className="text-xs font-medium text-foreground truncate">
            {user.nickname || user.username}
          </div>
          <div className="text-[10px] font-mono text-muted-foreground truncate flex items-center gap-1">
            <Shield className="h-2.5 w-2.5 text-emerald-500 shrink-0" />
            <span>@{user.username}</span>
          </div>
        </div>
      </div>

      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            onClick={handleLogout}
            className="h-7 w-7 shrink-0 text-muted-foreground hover:text-destructive hover:bg-destructive/10"
            aria-label="退出登录"
          >
            <LogOut className="h-3.5 w-3.5" />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="right">退出登录</TooltipContent>
      </Tooltip>
    </div>
  );

  return (
    <>
      <AppShell
        brand={brand}
        navItems={navItems}
        activeNav={tab}
        onSelectNav={(id) => setTab(id as typeof tab)}
        sidebarHeaderExtra={<AppSwitcher currentApp="remote" darkSurface compact align="start" side="right" />}
        sidebarFooter={sidebarFooter}
        maxWidthClass="max-w-7xl"
        topBarRight={
          <>
            <AppSwitcher currentApp="remote" darkSurface compact />
            <Button
              variant="ghost"
              size="icon"
              onClick={handleLogout}
              className="h-8 w-8 text-muted-foreground hover:text-destructive"
              aria-label="退出登录"
            >
              <LogOut className="h-4 w-4" />
            </Button>
          </>
        }
      >
        {tab === 'devices' && (
          <DeviceList
            devices={devices}
            latestVersion={latestVersion}
            relayOk={relayOk}
            activeRelayName={activeRelayName}
            isFallbackDO={isFallbackDO}
            loading={loadingDevices}
            onRefresh={loadDevices}
            onAddDevice={() => setPairOpen(true)}
            onConnect={(dev, mode) => openSessionInNewTab(dev, mode)}
            onConnectKVM={(dev) => openSessionInNewTab(dev, 'kvm')}
            onConnectVNC={(dev, port) => openSessionInNewTab(dev, 'vnc', port || 5900)}
            onConnectWebRDP={(dev, port) => openSessionInNewTab(dev, 'rdp', port || 3389)}
            onConnectRDP={(dev, port) => handleConnectRDP(dev, port || 3389)}
            onPushUpdate={handlePushUpdate}
            onOpenServices={(devId) => {
              setSelectedServiceDeviceId(devId);
              setTab('services');
            }}
            onUpdateDevice={handleUpdateDevice}
            onDeleteDevice={handleDeleteDevice}
            onWakeDevice={handleWakeDevice}
            onShareDevice={(dev) => openShareModal(dev)}
            onPowerAction={handlePowerAction}
            onToast={showToast}
          />
        )}

        {tab === 'wall' && (
          <Suspense fallback={PanelFallback}>
            <MonitorWallPanel
              devices={devices}
              onRefreshDevices={loadDevices}
              onConnect={(dev, mode) => openSessionInNewTab(dev, mode)}
              onShareDevice={(dev) => openShareModal(dev)}
              onWakeDevice={handleWakeDevice}
              onPowerAction={handlePowerAction}
              onToast={showToast}
            />
          </Suspense>
        )}

        {tab === 'sync' && (
          <Suspense fallback={PanelFallback}>
            <SyncPanel devices={devices} onToast={showToast} />
          </Suspense>
        )}

        {tab === 'ops' && (
          <Suspense fallback={PanelFallback}>
            <FleetOpsPanel
              devices={devices}
              onOpenShareModal={(dev) => openShareModal(dev)}
              shareRefreshSignal={shareRefreshSignal}
              onToast={showToast}
            />
          </Suspense>
        )}

        {tab === 'forwards' && (
          <Suspense fallback={PanelFallback}>
            <ForwardsPanel devices={devices} onToast={showToast} />
          </Suspense>
        )}

        {tab === 'services' && (
          <Suspense fallback={PanelFallback}>
            <ServicesPanel devices={devices} preselectedDeviceId={selectedServiceDeviceId} onToast={showToast} />
          </Suspense>
        )}

        {tab === 'relays' && (
          <Suspense fallback={PanelFallback}>
            <RelayNodesPanel onToast={showToast} />
          </Suspense>
        )}

        {tab === 'agent' && (
          <Suspense fallback={PanelFallback}>
            <AgentSkillPanel onToast={showToast} />
          </Suspense>
        )}

        {tab === 'audit' && (
          <div>
            <PageHeader
              title="连接审计"
              description="最近 30 条远程桌面、终端、VNC/RDP 与 AI Agent 调度连接记录。"
            />
            <Card className="overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-muted/40 text-muted-foreground border-b border-border text-[11px]">
                    <tr>
                      <th className="px-4 py-2.5 font-medium">时间</th>
                      <th className="px-4 py-2.5 font-medium">目标设备</th>
                      <th className="px-4 py-2.5 font-medium">模式</th>
                      <th className="px-4 py-2.5 font-medium">来源 IP</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {auditLogs.length === 0 ? (
                      <tr>
                        <td colSpan={4} className="px-4 py-10 text-center text-muted-foreground">
                          暂无连接记录
                        </td>
                      </tr>
                    ) : (
                      auditLogs.map((l) => (
                        <tr key={l.id} className="hover:bg-accent/40 transition-colors">
                          <td className="px-4 py-3 font-mono text-muted-foreground">
                            {new Date(l.created_at).toLocaleString()}
                          </td>
                          <td className="px-4 py-3 text-foreground font-medium">
                            {l.device_name || l.device_id}
                          </td>
                          <td className="px-4 py-3">
                            <Badge variant="secondary">{auditModeLabel(l.mode)}</Badge>
                          </td>
                          <td className="px-4 py-3 font-mono text-muted-foreground">
                            {l.client_ip || '-'}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </Card>
          </div>
        )}
      </AppShell>

      {pairOpen && (
        <Suspense fallback={null}>
          <PairDeviceModal
            open={pairOpen}
            devices={devices}
            onClose={() => {
              setPairOpen(false);
              loadDevices();
            }}
            onDeployed={() => loadDevices()}
          />
        </Suspense>
      )}

      {shareModalOpen && (
        <Suspense fallback={null}>
          <ShareModal
            open={shareModalOpen}
            device={shareModalDevice}
            devices={devices}
            onClose={() => {
              setShareModalOpen(false);
              setShareModalDevice(null);
            }}
            onCreated={() => setShareRefreshSignal((n) => n + 1)}
            onToast={showToast}
          />
        </Suspense>
      )}

      {activeTicket && (
        <Suspense fallback={FullscreenFallback}>
          <RemoteDesktop
            ticket={activeTicket}
            initialDisplay={initialDisplay}
            initialInputOnly={activeTicketInputOnly}
            onExit={() => {
              setActiveTicket(null);
              setActiveTicketInputOnly(false);
              setInitialDisplay(0);
            }}
          />
        </Suspense>
      )}

      {activeVNCTicket && (
        <Suspense fallback={FullscreenFallback}>
          <RemoteVNC
            ticket={activeVNCTicket}
            onChangePort={(port) => handleConnectVNC(activeVNCTicket.device, port)}
            onExit={() => {
              setActiveVNCTicket(null);
            }}
          />
        </Suspense>
      )}

      {activeWebRDPTicket && (
        <Suspense fallback={FullscreenFallback}>
          <RemoteRDP
            ticket={activeWebRDPTicket}
            onChangePort={(port) => handleConnectWebRDP(activeWebRDPTicket.device, port)}
            onExit={() => {
              setActiveWebRDPTicket(null);
            }}
          />
        </Suspense>
      )}

      {activeRDPTicket && (
        <Suspense fallback={null}>
          <NativeRDPModal
            ticket={activeRDPTicket}
            onOpenWebRDP={() => {
              const dev = activeRDPTicket.device;
              const p = activeRDPTicket.port;
              setActiveRDPTicket(null);
              openSessionInNewTab(dev, 'rdp', p);
            }}
            onClose={() => setActiveRDPTicket(null)}
          />
        </Suspense>
      )}
    </>
  );
}
