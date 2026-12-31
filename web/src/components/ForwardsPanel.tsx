import React, { useEffect, useState } from 'react';
import {
  Network,
  Plus,
  Trash2,
  RefreshCw,
  Copy,
  Check,
  Zap,
  Shield,
  Power,
  Terminal,
} from 'lucide-react';
import { fetchApi } from '../api';
import { DeviceItem } from '../types';

interface PortForwardItem {
  id: string;
  device_id: string;
  device_name?: string;
  device_slug?: string;
  device_os?: string;
  name: string;
  local_host: string;
  local_port: number;
  remote_port: number;
  enabled: boolean;
  remark: string;
  public_host: string;
  public_endpoint: string;
  listening: boolean;
  active_conns: number;
  listen_error?: string;
}

interface FRPSProxyItem {
  name: string;
  type: string;
  status: string;
  cur_conns: number;
  today_traffic_in: number;
  today_traffic_out: number;
  remote_port?: number;
}

interface FRPSStatus {
  enabled: boolean;
  embedded?: boolean;
  bind_port: number;
  version?: string;
  client_counts?: number;
  cur_conns?: number;
  proxies?: FRPSProxyItem[];
  error?: string;
}

interface Props {
  devices: DeviceItem[];
  onToast: (msg: string) => void;
}

export const ForwardsPanel: React.FC<Props> = ({ devices, onToast }) => {
  const [forwards, setForwards] = useState<PortForwardItem[]>([]);
  const [ecsIp, setEcsIp] = useState('');
  const [directWsUrl, setDirectWsUrl] = useState('');
  const [frpsPort, setFrpsPort] = useState(7000);
  const [frpsStatus, setFrpsStatus] = useState<FRPSStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [copiedKey, setCopiedKey] = useState('');

  // Create form
  const [deviceId, setDeviceId] = useState(devices[0]?.id || '');
  const [name, setName] = useState('Win11 原生 RDP');
  const [localHost, setLocalHost] = useState('127.0.0.1');
  const [localPort, setLocalPort] = useState(3389);
  const [remotePort, setRemotePort] = useState(13389);
  const [creating, setCreating] = useState(false);

  // Native frpc.toml generator state
  const [frpMode, setFrpMode] = useState<'xtcp' | 'tcp'>('xtcp');
  const [frpToken, setFrpToken] = useState('<你的 frps auth.token>');
  const [frpSk, setFrpSk] = useState('cf_xtcp_secret_key');

  useEffect(() => {
    if (!deviceId && devices.length > 0) setDeviceId(devices[0].id);
  }, [devices, deviceId]);

  const loadForwards = async () => {
    setLoading(true);
    try {
      const res = await fetchApi<{
        forwards: PortForwardItem[];
        ecs_public_ip: string;
        direct_ws_url: string;
        frps_port: number;
        frps_status?: FRPSStatus;
      }>('/api/forwards');
      setForwards(res.forwards || []);
      setEcsIp(res.ecs_public_ip || '');
      setDirectWsUrl(res.direct_ws_url || '');
      if (res.frps_port) setFrpsPort(res.frps_port);
      if (res.frps_status) setFrpsStatus(res.frps_status);
    } catch (e: any) {
      onToast(e.message || '加载端口穿透规则失败');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadForwards();
  }, []);

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(''), 1800);
    } catch {}
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!deviceId) return onToast('请先选择目标设备');
    setCreating(true);
    try {
      const res = await fetchApi<{ ok: boolean; sync?: { ok: boolean; error?: string } }>('/api/forwards', {
        method: 'POST',
        body: JSON.stringify({
          device_id: deviceId,
          name: name.trim(),
          local_host: localHost.trim() || '127.0.0.1',
          local_port: localPort,
          remote_port: remotePort,
        }),
      });
      if (res.sync && !res.sync.ok) {
        onToast(`规则已保存，但同步 ECS 提醒：${res.sync.error}`);
      } else {
        onToast(`已创建并下发 ECS 端口穿透 :${remotePort} → ${localHost}:${localPort}`);
      }
      await loadForwards();
    } catch (e: any) {
      onToast(e.message || '创建失败');
    } finally {
      setCreating(false);
    }
  };

  const handleToggle = async (item: PortForwardItem) => {
    try {
      const res = await fetchApi<{ ok?: boolean; sync?: { ok: boolean; error?: string } }>(`/api/forwards/${item.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: !item.enabled }),
      });
      if (res?.sync && !res.sync.ok) {
        onToast(`状态已更新，但同步 ECS 提醒：${res.sync.error || '同步失败'}`);
      }
      await loadForwards();
    } catch (e: any) {
      onToast(e.message || '切换失败');
    }
  };

  const handleDelete = async (item: PortForwardItem) => {
    if (!window.confirm(`确定删除端口映射「${item.name}」(:${item.remote_port}) 吗？`)) return;
    try {
      const res = await fetchApi<{ ok?: boolean; sync?: { ok: boolean; error?: string } }>(`/api/forwards/${item.id}`, {
        method: 'DELETE',
      });
      if (res?.sync && !res.sync.ok) {
        onToast(`已删除映射规则，但同步 ECS 提醒：${res.sync.error || '同步失败'}`);
      } else {
        onToast('已删除映射规则');
      }
      await loadForwards();
    } catch (e: any) {
      onToast(e.message || '删除失败');
    }
  };

  const handleResync = async () => {
    setSyncing(true);
    try {
      const res = await fetchApi<{ ok: boolean; error?: string }>('/api/forwards/sync', { method: 'POST' });
      onToast(res.ok ? '已将全部端口映射规则同步至当前活跃 ECS' : res.error || '同步失败');
      await loadForwards();
    } catch (e: any) {
      onToast(e.message || '同步失败');
    } finally {
      setSyncing(false);
    }
  };

  const selectedDev = devices.find((d) => d.id === deviceId);
  const frpProxyName = `${selectedDev?.slug || 'pc'}-${localPort}`;
  const frpcServerCfg =
    frpMode === 'xtcp'
      ? `serverAddr = "${ecsIp || '<ECS_IP>'}"
serverPort = ${frpsPort}
auth.token = "${frpToken}"

[[proxies]]
name = "${frpProxyName}"
type = "xtcp"
secretKey = "${frpSk}"
localIP = "${localHost}"
localPort = ${localPort}`
      : `serverAddr = "${ecsIp || '<ECS_IP>'}"
serverPort = ${frpsPort}
auth.token = "${frpToken}"

[[proxies]]
name = "${frpProxyName}"
type = "tcp"
localIP = "${localHost}"
localPort = ${localPort}
remotePort = ${remotePort}`;

  const frpcVisitorCfg = `serverAddr = "${ecsIp || '<ECS_IP>'}"
serverPort = ${frpsPort}
auth.token = "${frpToken}"

[[visitors]]
name = "${frpProxyName}-visitor"
type = "xtcp"
serverName = "${frpProxyName}"
secretKey = "${frpSk}"
bindAddr = "127.0.0.1"
bindPort = ${remotePort}`;

  return (
    <div className="space-y-6">
      {/* Architecture & 4-tier speed banner */}
      <div className="rounded-2xl border border-emerald-500/30 bg-emerald-500/5 p-4 flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-sm font-semibold text-emerald-300">
            <Zap className="w-4 h-4" />
            国内 20ms 直连加速 + WebRTC P2P (XTCP) + 内置 FRP 端口穿透已启用
          </div>
          <p className="text-xs text-slate-300 leading-relaxed">
            Agent 与本机 <code className="text-foreground/90">tcp-proxy / ssh-proxy / 原生RDP</code> 现已自动按{' '}
            <span className="text-emerald-300 font-medium">
              ① 局域网 1ms → ② 跨网 P2P XTCP 打洞 (~10ms 零 ECS 流量) → ③ 国内 ECS 20ms 直连 ({directWsUrl || '自动'}) → ④ CF 兜底
            </span>{' '}
            四级择优，彻底告别 425ms 海外绕路！
          </p>
        </div>
        <button
          onClick={handleResync}
          disabled={syncing}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium shrink-0 transition"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />
          同步全部规则到 ECS
        </button>
      </div>

      {/* Built-in FRP Port Forward Creation */}
      <div className="rounded-2xl border border-slate-800 bg-card p-5 space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-sm font-semibold text-white flex items-center gap-2">
              <Network className="w-4 h-4 text-foreground/90" />
              内置 FRP 公网 TCP 端口映射（免装 frpc · 换 ECS 一键迁移）
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              直接将内网设备端口暴露到 ECS 公网 IP（如 <code className="text-slate-300">{ecsIp || 'ECS_IP'}:13389</code>），任何设备免客户端直连（需在云厂商安全组放行对应公网端口）。
            </p>
          </div>
        </div>

        {/* Quick presets */}
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          <span className="text-slate-400 mr-1">快捷模板：</span>
          {[
            { label: 'Win RDP (3389)', name: 'Windows 原生 RDP', lp: 3389, rp: 13389 },
            { label: 'Mac VNC (5900)', name: 'macOS 原生 VNC', lp: 5900, rp: 15900 },
            { label: 'SSH (22)', name: '直连 SSH', lp: 22, rp: 10022 },
            { label: '飞牛 Web (5666)', name: '飞牛 NAS Web', lp: 5666, rp: 15666 },
            { label: 'Home Assistant (8123)', name: 'Home Assistant', lp: 8123, rp: 18123 },
          ].map((t) => (
            <button
              key={t.label}
              type="button"
              onClick={() => {
                setName(t.name);
                setLocalPort(t.lp);
                setRemotePort(t.rp);
              }}
              className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 transition"
            >
              {t.label}
            </button>
          ))}
        </div>

        <form onSubmit={handleCreate} className="grid grid-cols-1 md:grid-cols-6 gap-3 items-end">
          <div className="md:col-span-2">
            <label className="block text-[11px] text-slate-400 mb-1">目标设备</label>
            <select
              value={deviceId}
              onChange={(e) => setDeviceId(e.target.value)}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white focus:border-foreground/40 focus:outline-none"
            >
              {devices.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name} ({d.online ? '在线' : '离线'} · {d.ip_local || d.os})
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-[11px] text-slate-400 mb-1">规则名称</label>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
            />
          </div>
          <div>
            <label className="block text-[11px] text-slate-400 mb-1">内网地址:端口</label>
            <div className="flex gap-1">
              <input
                value={localHost}
                onChange={(e) => setLocalHost(e.target.value)}
                className="w-2/3 rounded-lg border border-slate-700 bg-slate-950 px-2 py-2 text-xs text-white font-mono"
              />
              <input
                type="number"
                value={localPort}
                onChange={(e) => setLocalPort(Number(e.target.value) || 0)}
                required
                className="w-1/3 rounded-lg border border-slate-700 bg-slate-950 px-2 py-2 text-xs text-white font-mono"
              />
            </div>
          </div>
          <div>
            <label className="block text-[11px] text-slate-400 mb-1">ECS 公网端口</label>
            <input
              type="number"
              min={1024}
              max={65535}
              value={remotePort}
              onChange={(e) => setRemotePort(Number(e.target.value) || 0)}
              required
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white font-mono"
            />
          </div>
          <button
            type="submit"
            disabled={creating}
            className="inline-flex items-center justify-center gap-1.5 py-2 px-4 rounded-xl bg-primary hover:bg-primary disabled:opacity-50 text-primary-foreground text-xs font-medium transition"
          >
            <Plus className="w-3.5 h-3.5" />
            添加穿透
          </button>
        </form>

        {/* Active Forwards Table */}
        <div className="overflow-x-auto rounded-xl border border-slate-800">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-900/70 text-slate-400 border-b border-slate-800">
              <tr>
                <th className="px-4 py-2.5">名称 / 设备</th>
                <th className="px-4 py-2.5">公网直连地址</th>
                <th className="px-4 py-2.5">内网目标</th>
                <th className="px-4 py-2.5">ECS 监听状态</th>
                <th className="px-4 py-2.5 text-right">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {loading && forwards.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-4 py-6 text-center text-slate-500">
                    正在加载...
                  </td>
                </tr>
              ) : forwards.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-4 py-6 text-center text-slate-500">
                    暂无公网端口穿透规则（添加后立即在 ECS 上生效，支持 mstsc / VNC / SSH 直连）
                  </td>
                </tr>
              ) : (
                forwards.map((f) => (
                  <tr key={f.id} className="hover:bg-slate-800/30">
                    <td className="px-4 py-3">
                      <div className="font-medium text-slate-100">{f.name}</div>
                      <div className="text-[11px] text-slate-500">{f.device_name || f.device_id}</div>
                    </td>
                    <td className="px-4 py-3">
                      <div className="inline-flex items-center gap-1.5 font-mono text-foreground/90">
                        <span>{f.public_endpoint}</span>
                        <button
                          onClick={() => copyText(f.id, f.public_endpoint)}
                          className="p-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-300"
                          title="复制直连地址"
                        >
                          {copiedKey === f.id ? (
                            <Check className="w-3 h-3 text-emerald-400" />
                          ) : (
                            <Copy className="w-3 h-3" />
                          )}
                        </button>
                      </div>
                    </td>
                    <td className="px-4 py-3 font-mono text-slate-300">
                      {f.local_host}:{f.local_port}
                    </td>
                    <td className="px-4 py-3">
                      {!f.enabled ? (
                        <span className="px-2 py-0.5 rounded bg-slate-800 text-slate-400">已停用</span>
                      ) : f.listening ? (
                        <span className="px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/30 text-emerald-300">
                          监听中 · {f.active_conns} 连接
                        </span>
                      ) : (
                        <span
                          className="px-2 py-0.5 rounded bg-amber-500/15 border border-amber-500/30 text-amber-300"
                          title={f.listen_error || '未同步，请点右上角同步'}
                        >
                          {f.listen_error ? `异常: ${f.listen_error}` : '待同步'}
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          onClick={() => handleToggle(f)}
                          className={`p-1.5 rounded-lg border transition ${
                            f.enabled
                              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/20'
                              : 'border-slate-700 bg-slate-800 text-slate-400 hover:text-white'
                          }`}
                          title={f.enabled ? '停用端口映射' : '启用端口映射'}
                        >
                          <Power className="w-3.5 h-3.5" />
                        </button>
                        <button
                          onClick={() => handleDelete(f)}
                          className="p-1.5 rounded-lg border border-slate-800 hover:border-rose-500/40 hover:bg-rose-500/10 text-slate-400 hover:text-rose-400 transition"
                          title="删除"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Embedded native frps (:7000) status & frpc.toml generator (TCP + XTCP P2P) */}
      <div className="rounded-2xl border border-slate-800 bg-card p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-white flex items-center gap-2 flex-wrap">
              <Terminal className="w-4 h-4 text-foreground/90" />
              服务端内置标准 frps (:{frpsPort})（支持 XTCP P2P 点对点）
              {frpsStatus?.enabled ? (
                <span className="px-2 py-0.5 rounded-full text-[11px] font-normal bg-emerald-500/15 border border-emerald-500/30 text-emerald-300">
                  已集成至 remote-relay · v{frpsStatus.version || '0.61.1'} · 客户端 {frpsStatus.client_counts || 0} · 连接 {frpsStatus.cur_conns || 0}
                </span>
              ) : (
                <span className="px-2 py-0.5 rounded-full text-[11px] font-normal bg-slate-800 border border-slate-700 text-slate-400">
                  未启用或待连接
                </span>
              )}
            </h3>
            <p className="text-xs text-slate-400 mt-0.5">
              标准 <code className="text-slate-300">frps</code> 已直接内嵌进 <code className="text-slate-300">remote-relay</code> 单进程运行（无需额外安装独立 frp 服务，换新 ECS 一键随服务端迁移），路由器 / OpenWrt / 独立机器可直接用下方配置接入：
            </p>
          </div>
          <div className="inline-flex rounded-lg bg-slate-900 p-0.5 border border-slate-800 text-xs shrink-0">
            <button
              onClick={() => setFrpMode('xtcp')}
              className={`px-3 py-1 rounded-md transition ${
                frpMode === 'xtcp' ? 'bg-primary text-primary-foreground' : 'text-slate-400 hover:text-primary-foreground'
              }`}
            >
              XTCP 点对点 P2P（推荐）
            </button>
            <button
              onClick={() => setFrpMode('tcp')}
              className={`px-3 py-1 rounded-md transition ${
                frpMode === 'tcp' ? 'bg-primary text-primary-foreground' : 'text-slate-400 hover:text-primary-foreground'
              }`}
            >
              标准 TCP 中转
            </button>
          </div>
        </div>

        {frpsStatus?.proxies && frpsStatus.proxies.length > 0 && (
          <div className="rounded-xl border border-slate-800 bg-slate-950/70 overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400">
                  <th className="px-3 py-2 font-medium">frpc 代理名</th>
                  <th className="px-3 py-2 font-medium">协议</th>
                  <th className="px-3 py-2 font-medium">公网端口</th>
                  <th className="px-3 py-2 font-medium">状态 / 连接</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {frpsStatus.proxies.map((p) => (
                  <tr key={`${p.type}-${p.name}`}>
                    <td className="px-3 py-2 font-mono text-white">{p.name}</td>
                    <td className="px-3 py-2 uppercase text-foreground/90">{p.type}</td>
                    <td className="px-3 py-2 font-mono text-slate-300">{p.remote_port ? `:${p.remote_port}` : 'P2P / 私有'}</td>
                    <td className="px-3 py-2">
                      <span className={`px-2 py-0.5 rounded ${p.status === 'online' ? 'bg-emerald-500/15 text-emerald-300' : 'bg-slate-800 text-slate-400'}`}>
                        {p.status} · {p.cur_conns} 连接
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <div>
            <label className="block text-[11px] text-slate-400 mb-1">frps auth.token（安全不入库，仅本地填充）</label>
            <input
              value={frpToken}
              onChange={(e) => setFrpToken(e.target.value)}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white font-mono"
            />
          </div>
          {frpMode === 'xtcp' && (
            <div>
              <label className="block text-[11px] text-slate-400 mb-1">XTCP 点对点配对密钥 (secretKey)</label>
              <input
                value={frpSk}
                onChange={(e) => setFrpSk(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white font-mono"
              />
            </div>
          )}
        </div>

        <div className={`grid grid-cols-1 ${frpMode === 'xtcp' ? 'lg:grid-cols-2' : ''} gap-3`}>
          <div className="rounded-xl border border-slate-800 bg-slate-950/90 p-3 space-y-2">
            <div className="flex items-center justify-between text-[11px] text-slate-300">
              <span className="inline-flex items-center gap-1.5">
                <Shield className="w-3.5 h-3.5 text-foreground/90" />
                被控端 <code className="text-foreground/90">frpc.toml</code>
              </span>
              <button
                onClick={() => copyText('frpc_s', frpcServerCfg)}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200"
              >
                {copiedKey === 'frpc_s' ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                复制
              </button>
            </div>
            <pre className="text-[11px] font-mono text-emerald-300 overflow-x-auto whitespace-pre">{frpcServerCfg}</pre>
          </div>

          {frpMode === 'xtcp' && (
            <div className="rounded-xl border border-slate-800 bg-slate-950/90 p-3 space-y-2">
              <div className="flex items-center justify-between text-[11px] text-slate-300">
                <span className="inline-flex items-center gap-1.5">
                  <Shield className="w-3.5 h-3.5 text-foreground/90" />
                  控制端 Visitor <code className="text-foreground/90">frpc.toml</code>（连 127.0.0.1:{remotePort}）
                </span>
                <button
                  onClick={() => copyText('frpc_v', frpcVisitorCfg)}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200"
                >
                  {copiedKey === 'frpc_v' ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                  复制
                </button>
              </div>
              <pre className="text-[11px] font-mono text-foreground/90 overflow-x-auto whitespace-pre">{frpcVisitorCfg}</pre>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
