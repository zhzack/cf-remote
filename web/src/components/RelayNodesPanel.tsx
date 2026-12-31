import React, { useEffect, useState } from 'react';
import { Server, Plus, Trash2, CheckCircle2, RefreshCw, Copy, Check, Bell, Send, Cloud } from 'lucide-react';
import { fetchApi } from '../api';
import { RelayNodeItem } from '../types';

interface Props {
  onToast: (msg: string) => void;
}

export const RelayNodesPanel: React.FC<Props> = ({ onToast }) => {
  const [nodes, setNodes] = useState<RelayNodeItem[]>([]);
  const [edgeDo, setEdgeDo] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [copiedId, setCopiedId] = useState('');
  const [syncingId, setSyncingId] = useState('');

  // New ECS node form
  const [name, setName] = useState('');
  const [httpUrl, setHttpUrl] = useState('');
  const [turnHost, setTurnHost] = useState('');
  const [turnPort, setTurnPort] = useState(3478);
  const [creating, setCreating] = useState(false);

  // Webhook settings
  const [webhookUrl, setWebhookUrl] = useState('');
  const [savingWh, setSavingWh] = useState(false);

  const loadAll = async () => {
    setLoading(true);
    try {
      const [rRes, sRes] = await Promise.all([
        fetchApi<{ nodes: RelayNodeItem[]; edge_do: any }>('/api/relays'),
        fetchApi<{ webhook_url: string }>('/api/relays/settings'),
      ]);
      setNodes(rRes.nodes || []);
      setEdgeDo(rRes.edge_do || null);
      setWebhookUrl(sRes.webhook_url || '');
    } catch (e: any) {
      onToast(e.message || '加载中继节点失败');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadAll();
  }, []);

  const handleAddNode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !httpUrl.trim()) return;
    setCreating(true);
    try {
      await fetchApi('/api/relays', {
        method: 'POST',
        body: JSON.stringify({
          name: name.trim(),
          http_url: httpUrl.trim(),
          turn_host: turnHost.trim(),
          turn_port: turnPort,
        }),
      });
      onToast('新 ECS 中继节点已添加！可复制下方初始化脚本到新服务器一键部署');
      setName('');
      setHttpUrl('');
      setTurnHost('');
      await loadAll();
    } catch (e: any) {
      onToast(e.message || '添加失败');
    } finally {
      setCreating(false);
    }
  };

  const handleActivate = async (node: RelayNodeItem) => {
    try {
      const res = await fetchApi<{ notified_agents: number }>(`/api/relays/${node.id}/activate`, {
        method: 'POST',
      });
      onToast(`已切换主中继为「${node.name}」（已通知 ${res.notified_agents} 台在线设备自动无感切服）`);
      await loadAll();
    } catch (e: any) {
      onToast(e.message || '切换失败');
    }
  };

  const handleSyncRelease = async (node: RelayNodeItem) => {
    setSyncingId(node.id);
    try {
      const res = await fetchApi<any>(`/api/relays/${node.id}/sync-release`, {
        method: 'POST',
        body: JSON.stringify({ tag: 'latest' }),
      });
      if (res.ok) {
        onToast(`已从 GitHub Releases (${res.result?.tag || 'latest'}) 同步 ${res.result?.downloaded?.length || 0} 个安装包到该 ECS`);
      } else {
        onToast(`同步失败：${res.error || '未知错误'}`);
      }
      await loadAll();
    } catch (e: any) {
      onToast(e.message || '同步失败');
    } finally {
      setSyncingId('');
    }
  };

  const handleDeleteNode = async (node: RelayNodeItem) => {
    if (!window.confirm(`确定移除中继节点「${node.name}」吗？`)) return;
    try {
      await fetchApi(`/api/relays/${node.id}`, { method: 'DELETE' });
      onToast('已删除中继节点');
      await loadAll();
    } catch (e: any) {
      onToast(e.message || '删除中继节点失败');
    }
  };

  const copyCmd = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId(''), 1800);
    } catch {}
  };

  const saveWebhook = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingWh(true);
    try {
      await fetchApi('/api/relays/settings', {
        method: 'PUT',
        body: JSON.stringify({
          webhook_url: webhookUrl.trim(),
          webhook_events: ['pair', 'connect', 'ssh_deploy', 'relay_switch'],
        }),
      });
      onToast('Webhook 通知配置已保存');
    } catch (e: any) {
      onToast(e.message || '保存失败');
    } finally {
      setSavingWh(false);
    }
  };

  const testWebhook = async () => {
    try {
      await fetchApi('/api/relays/settings/test-webhook', { method: 'POST' });
      onToast('测试事件已发送至 EdgeNet / Webhook 频道');
    } catch (e: any) {
      onToast(e.message || '发送测试事件失败');
    }
  };

  return (
    <div className="space-y-6">
      {/* Cloudflare Edge DO Emergency Status */}
      <div className="rounded-2xl border border-border bg-secondary p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-start gap-3">
          <Cloud className="w-5 h-5 text-foreground/90 mt-0.5 shrink-0" />
          <div>
            <div className="text-sm font-semibold text-foreground/90">
              Cloudflare Edge Durable Object 应急信令兜底已就绪
            </div>
            <p className="text-xs text-foreground/90/80 mt-0.5">
              所有重要数据（设备台账、密钥、服务映射、节点配置）均永久存在 Cloudflare D1。即使旧 ECS 到期离线，所有设备都会自动切入 CF 应急信令保持 P2P 不断联，待新 ECS 上线后一键热切换即可。
            </p>
          </div>
        </div>
        <div className="text-xs font-mono text-foreground/90 shrink-0">
          应急在线设备：{edgeDo?.online_agents ?? 0} 台
        </div>
      </div>

      {/* Relay nodes list */}
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold text-white">无状态 ECS 中继节点池（可随时无缝迁移换机）</h3>
          <button
            onClick={loadAll}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            刷新节点健康度
          </button>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {nodes.map((n) => (
            <div
              key={n.id}
              className={`rounded-2xl border p-4 space-y-3 ${
                n.is_active ? 'border-emerald-500/50 bg-card/90' : 'border-slate-800 bg-secondary/80'
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div>
                  <div className="flex items-center gap-2">
                    <Server className="w-4 h-4 text-foreground/90" />
                    <span className="font-semibold text-sm text-white">{n.name}</span>
                    {n.is_active && (
                      <span className="px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 text-[10px] font-medium">
                        当前主节点
                      </span>
                    )}
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] ${
                        n.health.ok ? 'bg-secondary text-foreground/90' : 'bg-rose-500/15 text-rose-300'
                      }`}
                    >
                      {n.health.ok ? `在线 ${n.health.latency_ms}ms` : '离线/不可达'}
                    </span>
                  </div>
                  <div className="text-[11px] font-mono text-slate-400 mt-1 space-y-0.5">
                    <div>信令：{n.ws_url}</div>
                    <div>
                      TURN：{n.turn_host ? `${n.turn_host}:${n.turn_port}` : '未配置'} · 在线 Agent：
                      {n.health.online_agents ?? 0} · 缓存安装包：{n.health.cached_files?.length ?? 0} 个
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  {!n.is_active && (
                    <button
                      onClick={() => handleActivate(n)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium"
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      设为主节点
                    </button>
                  )}
                  <button
                    onClick={() => handleSyncRelease(n)}
                    disabled={syncingId === n.id || !n.health.ok}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-200 text-xs"
                    title="从 GitHub Releases 拉取最新版客户端二进制缓存到此 ECS"
                  >
                    <RefreshCw className={`w-3 h-3 ${syncingId === n.id ? 'animate-spin' : ''}`} />
                    同步安装包
                  </button>
                  <button
                    onClick={() => handleDeleteNode(n)}
                    className="p-1.5 rounded-lg text-slate-400 hover:text-rose-400 hover:bg-rose-500/10"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-2.5 flex items-center justify-between gap-2">
                <div className="text-[11px] text-slate-400 truncate font-mono">
                  新机初始化：{n.bootstrap_cmd}
                </div>
                <button
                  onClick={() => copyCmd(n.id, n.bootstrap_cmd)}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-200 shrink-0"
                >
                  {copiedId === n.id ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                  复制
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Add new ECS node form */}
      <form onSubmit={handleAddNode} className="rounded-2xl border border-slate-800 bg-card p-5 space-y-3.5">
        <div className="text-sm font-semibold text-white">新增备用 / 新迁入 ECS 中继节点</div>
        <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
          <input
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="节点名称（如：腾讯云广州轻量）"
            className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
          />
          <input
            required
            value={httpUrl}
            onChange={(e) => setHttpUrl(e.target.value)}
            placeholder="HTTPS 信令地址（如 https://relay2.b1uegrey.xyz）"
            className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white font-mono"
          />
          <input
            value={turnHost}
            onChange={(e) => setTurnHost(e.target.value)}
            placeholder="TURN 公网 IP（如 1.2.3.4）"
            className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white font-mono"
          />
          <div className="flex gap-2">
            <input
              type="number"
              value={turnPort}
              onChange={(e) => setTurnPort(Number(e.target.value) || 3478)}
              className="w-24 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-2 text-xs text-white"
            />
            <button
              type="submit"
              disabled={creating}
              className="flex-1 inline-flex items-center justify-center gap-1 rounded-lg bg-primary hover:bg-primary/90 text-primary-foreground text-xs font-medium"
            >
              <Plus className="w-3.5 h-3.5" />
              添加节点
            </button>
          </div>
        </div>
      </form>

      {/* EdgeNet / cf-webhook integration */}
      <form onSubmit={saveWebhook} className="rounded-2xl border border-slate-800 bg-card p-5 space-y-3">
        <div className="flex items-center gap-2">
          <Bell className="w-4 h-4 text-amber-400" />
          <h3 className="text-sm font-semibold text-white">EdgeNet（cf-webhook）安全事件通知联动</h3>
        </div>
        <p className="text-xs text-slate-400">
          填入你在 <code className="text-foreground/90">https://net.b1uegrey.xyz</code> 创建的 Webhook 频道地址，设备配对、远程桌面/SSH 连接、SSH 一键部署与 ECS 主节点切换事件将实时推送过去。
        </p>
        <div className="flex flex-col sm:flex-row gap-2.5">
          <input
            value={webhookUrl}
            onChange={(e) => setWebhookUrl(e.target.value)}
            placeholder="https://net.b1uegrey.xyz/bin/<你的频道ID>"
            className="flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white font-mono"
          />
          <button
            type="submit"
            disabled={savingWh}
            className="px-4 py-2 rounded-lg bg-primary hover:bg-primary/90 text-primary-foreground text-xs font-medium"
          >
            保存配置
          </button>
          <button
            type="button"
            disabled={!webhookUrl.trim()}
            onClick={testWebhook}
            className="inline-flex items-center justify-center gap-1 px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-200 text-xs"
          >
            <Send className="w-3.5 h-3.5" />
            发送测试
          </button>
        </div>
      </form>
    </div>
  );
};
