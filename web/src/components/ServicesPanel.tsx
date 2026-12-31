import React, { useEffect, useState } from 'react';
import { Globe, Plus, Trash2, ExternalLink, Zap, Lock, Shield, RefreshCw } from 'lucide-react';
import { fetchApi } from '../api';
import { DeviceItem, DeviceServiceItem } from '../types';

interface Props {
  devices: DeviceItem[];
  preselectedDeviceId?: string;
  onToast: (msg: string) => void;
}

export const ServicesPanel: React.FC<Props> = ({ devices, preselectedDeviceId, onToast }) => {
  const [services, setServices] = useState<DeviceServiceItem[]>([]);
  const [loading, setLoading] = useState(false);

  const [deviceId, setDeviceId] = useState(preselectedDeviceId || devices[0]?.id || '');
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [targetUrl, setTargetUrl] = useState('http://127.0.0.1:8080');
  const [lanUrl, setLanUrl] = useState('');
  const [authMode, setAuthMode] = useState<'sso' | 'password' | 'public'>('sso');
  const [password, setPassword] = useState('');
  const [lanRedirect, setLanRedirect] = useState(true);
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    if (preselectedDeviceId) setDeviceId(preselectedDeviceId);
    else if (!deviceId && devices[0]?.id) setDeviceId(devices[0].id);
  }, [preselectedDeviceId, devices]);

  const loadServices = async () => {
    setLoading(true);
    try {
      const res = await fetchApi<{ services: DeviceServiceItem[] }>('/api/services');
      setServices(res.services || []);
    } catch (e: any) {
      onToast(e.message || '加载子服务失败');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadServices();
  }, []);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!deviceId || !slug.trim() || !targetUrl.trim()) return;
    setCreating(true);
    try {
      const res = await fetchApi<{ url: string }>('/api/services', {
        method: 'POST',
        body: JSON.stringify({
          device_id: deviceId,
          name: name.trim() || slug.trim(),
          slug: slug.trim(),
          target_url: targetUrl.trim(),
          lan_url: lanUrl.trim(),
          auth_mode: authMode,
          access_password: password.trim(),
          lan_redirect: lanRedirect,
        }),
      });
      onToast(`子服务已创建：${res.url}`);
      setName('');
      setSlug('');
      setLanUrl('');
      setPassword('');
      await loadServices();
    } catch (e: any) {
      onToast(e.message || '创建失败');
    } finally {
      setCreating(false);
    }
  };

  const handleDelete = async (s: DeviceServiceItem) => {
    if (!window.confirm(`确定删除服务映射「${s.name} (${s.domain})」吗？`)) return;
    try {
      await fetchApi(`/api/services/${s.id}`, { method: 'DELETE' });
      onToast('已删除服务映射');
      await loadServices();
    } catch (e: any) {
      onToast(e.message || '删除服务映射失败');
    }
  };

  return (
    <div className="space-y-6">
      {/* Create form */}
      <form
        onSubmit={handleCreate}
        className="rounded-2xl border border-slate-800 bg-card p-5 space-y-4"
      >
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-sm font-semibold text-white">为设备本地服务分配专属子域名（s-*.b1uegrey.xyz）</h3>
            <p className="text-xs text-slate-400 mt-0.5">
              无需额外进程，直接复用在线 remote-agent 隧道；同局域网自动指纹探测直连内网，异地无缝走云端安全代理
            </p>
          </div>
          <button
            type="button"
            onClick={loadServices}
            className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
          <div>
            <label className="block text-xs text-slate-400 mb-1">所属设备 *</label>
            <select
              required
              value={deviceId}
              onChange={(e) => setDeviceId(e.target.value)}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
            >
              <option value="">请选择设备</option>
              {devices.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.online ? '🟢' : '⚪'} {d.name} ({d.ip_local || d.os})
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-xs text-slate-400 mb-1">专属子域名 *</label>
            <div className="flex items-center rounded-lg border border-slate-700 bg-slate-950 overflow-hidden">
              <span className="px-2 text-xs text-slate-500 bg-slate-900 py-2">s-</span>
              <input
                required
                value={slug}
                onChange={(e) => setSlug(e.target.value)}
                placeholder="nas / ha / dev"
                className="w-full bg-transparent px-2 py-2 text-xs text-white focus:outline-none"
              />
            </div>
          </div>

          <div>
            <label className="block text-xs text-slate-400 mb-1">目标本地地址 *</label>
            <input
              required
              value={targetUrl}
              onChange={(e) => setTargetUrl(e.target.value)}
              placeholder="http://127.0.0.1:5666"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white font-mono"
            />
          </div>

          <div>
            <label className="block text-xs text-slate-400 mb-1">服务名称</label>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如：飞牛 NAS 桌面"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-4 gap-3 items-end">
          <div>
            <label className="block text-xs text-slate-400 mb-1">访问鉴权</label>
            <select
              value={authMode}
              onChange={(e) => setAuthMode(e.target.value as any)}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
            >
              <option value="sso">SSO 统一登录保护（推荐）</option>
              <option value="password">独立访问密码</option>
              <option value="public">公开免密访问</option>
            </select>
          </div>

          {authMode === 'password' ? (
            <div>
              <label className="block text-xs text-slate-400 mb-1">访问密码 *</label>
              <input
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="设置访问密码"
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
              />
            </div>
          ) : (
            <div>
              <label className="block text-xs text-slate-400 mb-1">自定义局域网直连地址（可选）</label>
              <input
                value={lanUrl}
                onChange={(e) => setLanUrl(e.target.value)}
                placeholder="留空自动使用设备内网 IP + 端口"
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white font-mono"
              />
            </div>
          )}

          <label className="inline-flex items-center gap-2 text-xs text-slate-300 pb-2 cursor-pointer">
            <input
              type="checkbox"
              checked={lanRedirect}
              onChange={(e) => setLanRedirect(e.target.checked)}
              className="rounded border-slate-600"
            />
            同局域网自动指纹探测并高速直连
          </label>

          <button
            type="submit"
            disabled={creating || !deviceId}
            className="inline-flex items-center justify-center gap-1.5 py-2 px-4 rounded-xl bg-primary hover:bg-primary disabled:opacity-40 text-primary-foreground text-xs font-medium transition"
          >
            <Plus className="w-4 h-4" />
            {creating ? '创建中...' : '分配子域名'}
          </button>
        </div>
      </form>

      {/* Services list */}
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
        {services.length === 0 ? (
          <div className="col-span-full rounded-2xl border border-dashed border-slate-800 p-10 text-center text-xs text-slate-500">
            暂未分配任何设备子服务子域名，在上方表单添加即可立即生效（例如将飞牛 NAS `127.0.0.1:5666` 映射为 `https://s-nas.b1uegrey.xyz`）。
          </div>
        ) : (
          services.map((s) => (
            <div
              key={s.id}
              className="rounded-2xl border border-slate-800 bg-secondary/90 p-4 flex flex-col justify-between gap-3"
            >
              <div>
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <Globe className="w-4 h-4 text-foreground/90 shrink-0" />
                      <h4 className="font-semibold text-sm text-white truncate">{s.name}</h4>
                    </div>
                    <div className="text-[11px] text-slate-400 mt-0.5 flex items-center gap-1.5">
                      <span>设备：{s.device_name}</span>
                      <span>·</span>
                      <span className="inline-flex items-center gap-0.5 text-slate-300">
                        {s.auth_mode === 'sso' ? (
                          <>
                            <Shield className="w-3 h-3 text-foreground/90" /> SSO
                          </>
                        ) : s.auth_mode === 'password' ? (
                          <>
                            <Lock className="w-3 h-3 text-amber-400" /> 密码
                          </>
                        ) : (
                          '公开'
                        )}
                      </span>
                    </div>
                  </div>
                  <button
                    onClick={() => handleDelete(s)}
                    className="p-1.5 rounded-lg text-slate-400 hover:text-rose-400 hover:bg-rose-500/10"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>

                <div className="mt-3 space-y-1.5 rounded-xl bg-slate-950/70 border border-slate-800/80 p-2.5 text-[11px] font-mono">
                  <div className="text-foreground/90 truncate">{s.url}</div>
                  <div className="text-slate-400 truncate">目标：{s.target_url}</div>
                  {s.lan_url && <div className="text-emerald-400/90 truncate">内网：{s.lan_url}</div>}
                </div>
              </div>

              <div className="flex items-center gap-2">
                {s.same_lan_hint && s.lan_url && (
                  <a
                    href={s.lan_url}
                    target="_blank"
                    rel="noreferrer"
                    className="flex-1 inline-flex items-center justify-center gap-1 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium transition"
                  >
                    <Zap className="w-3.5 h-3.5" />
                    局域网直连
                  </a>
                )}
                <a
                  href={s.url}
                  target="_blank"
                  rel="noreferrer"
                  className="flex-1 inline-flex items-center justify-center gap-1 py-2 rounded-xl bg-secondary hover:bg-primary text-primary-foreground text-xs font-medium transition"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  {s.same_lan_hint ? '智能/公网打开' : '公网打开'}
                </a>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
};
