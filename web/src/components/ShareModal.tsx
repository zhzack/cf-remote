import React, { useEffect, useState } from 'react';
import { Dialog, DialogContent } from '@b1uegrey/ui';
import {
  X,
  Share2,
  Eye,
  MousePointer2,
  Copy,
  Check,
  Clock,
  ShieldAlert,
  ExternalLink,
  RefreshCw,
} from 'lucide-react';
import { fetchApi } from '../api';
import { DeviceItem } from '../types';

interface CreatedShare {
  id: string;
  token: string;
  share_url: string;
  expires_at: number;
  permission: 'view' | 'control';
}

interface Props {
  open: boolean;
  device: DeviceItem | null;
  devices?: DeviceItem[];
  onClose: () => void;
  onCreated?: (share: CreatedShare) => void;
  onToast?: (msg: string) => void;
}

const TTL_OPTIONS = [
  { label: '15 分钟', value: 15 },
  { label: '30 分钟', value: 30 },
  { label: '2 小时', value: 120 },
  { label: '24 小时', value: 1440 },
];

export const ShareModal: React.FC<Props> = ({
  open,
  device,
  devices = [],
  onClose,
  onCreated,
  onToast,
}) => {
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>('');
  const [permission, setPermission] = useState<'view' | 'control'>('view');
  const [ttlMinutes, setTtlMinutes] = useState<number>(30);
  const [maxUses, setMaxUses] = useState<string>('');
  const [label, setLabel] = useState<string>('');
  const [submitting, setSubmitting] = useState(false);
  const [created, setCreated] = useState<CreatedShare | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    setCreated(null);
    setError('');
    setCopied(false);
    setPermission('view');
    setTtlMinutes(30);
    setMaxUses('');
    setLabel('');
    if (device) {
      setSelectedDeviceId(device.id);
    } else if (devices.length > 0) {
      const firstOnline = devices.find((d) => d.online) || devices[0];
      setSelectedDeviceId(firstOnline?.id || '');
    } else {
      setSelectedDeviceId('');
    }
  }, [open, device, devices]);

  if (!open) return null;

  const targetDevice = device || devices.find((d) => d.id === selectedDeviceId) || null;

  const fullShareUrl = created
    ? created.share_url?.startsWith('http')
      ? created.share_url
      : `${window.location.origin}${created.share_url?.startsWith('/') ? created.share_url : `/share/${created.token}`}`
    : '';

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const devId = device?.id || selectedDeviceId;
    if (!devId) {
      setError('请选择要分享的目标设备');
      return;
    }
    setSubmitting(true);
    setError('');
    try {
      const payload: Record<string, any> = {
        device_id: devId,
        permission,
        ttl_minutes: ttlMinutes,
      };
      if (label.trim()) payload.label = label.trim();
      const parsedMax = parseInt(maxUses, 10);
      if (Number.isFinite(parsedMax) && parsedMax > 0) {
        payload.max_uses = parsedMax;
      }
      const res = await fetchApi<CreatedShare>('/api/shares', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      setCreated(res);
      onCreated?.(res);
      onToast?.('临时访客分享链接已生成');
    } catch (err: any) {
      setError(err?.message || '创建分享链接失败');
    } finally {
      setSubmitting(false);
    }
  };

  const handleCopy = async () => {
    if (!fullShareUrl) return;
    try {
      await navigator.clipboard.writeText(fullShareUrl);
      setCopied(true);
      onToast?.('分享链接已复制到剪贴板');
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      onToast?.('复制失败，请手动选中链接复制');
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        hideCloseButton
        className="w-full max-w-md p-0 gap-0 rounded-2xl border border-border bg-card shadow-2xl overflow-hidden"
      >
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-800">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-xl bg-secondary border border-border text-foreground/90 flex items-center justify-center">
              <Share2 className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-semibold text-white">生成临时访客链接</h3>
              <p className="text-[11px] text-slate-400">
                {targetDevice ? `目标设备：${targetDevice.name}` : '无需账号登录，到期自动失效'}
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5">
          {created ? (
            <div className="space-y-4">
              <div className="rounded-xl border border-emerald-500/35 bg-emerald-500/10 p-3.5 space-y-2">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-emerald-300">分享链接已就绪</span>
                  <span
                    className={`px-2 py-0.5 rounded-full text-[11px] border ${
                      created.permission === 'control'
                        ? 'border-amber-500/40 bg-amber-500/15 text-amber-300'
                        : 'border-border bg-secondary text-foreground/90'
                    }`}
                  >
                    {created.permission === 'control' ? '允许键鼠控制' : '仅观看 (只读)'}
                  </span>
                </div>
                <div className="rounded-lg border border-slate-700/90 bg-slate-950/90 p-2.5 font-mono text-xs text-foreground/90 break-all select-all">
                  {fullShareUrl}
                </div>
                <div className="flex items-center justify-between text-[11px] text-slate-400">
                  <span className="inline-flex items-center gap-1">
                    <Clock className="w-3 h-3" />
                    过期时间：{new Date(created.expires_at).toLocaleString()}
                  </span>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleCopy}
                  className="flex-1 inline-flex items-center justify-center gap-1.5 py-2.5 px-4 rounded-xl bg-primary hover:bg-primary/90 text-primary-foreground text-xs font-semibold transition"
                >
                  {copied ? <Check className="w-4 h-4 text-emerald-200" /> : <Copy className="w-4 h-4" />}
                  {copied ? '已复制链接' : '一键复制链接'}
                </button>
                <a
                  href={fullShareUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center justify-center gap-1 py-2.5 px-3.5 rounded-xl border border-slate-700 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs transition"
                  title="在新标签页预览访客落地页"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  预览
                </a>
              </div>

              <div className="flex items-center justify-between pt-1">
                <button
                  type="button"
                  onClick={() => setCreated(null)}
                  className="text-xs text-slate-400 hover:text-foreground/90 transition"
                >
                  继续生成另一个链接
                </button>
                <button
                  type="button"
                  onClick={onClose}
                  className="px-4 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs transition"
                >
                  完成
                </button>
              </div>
            </div>
          ) : (
            <form onSubmit={handleSubmit} className="space-y-4 text-xs">
              {!device && (
                <div>
                  <label className="block text-slate-300 font-medium mb-1.5">选择设备</label>
                  <select
                    value={selectedDeviceId}
                    onChange={(e) => setSelectedDeviceId(e.target.value)}
                    className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 focus:border-foreground/40 focus:outline-none"
                  >
                    <option value="">请选择设备...</option>
                    {devices.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.online ? '🟢 ' : '⚫ '}
                        {d.name} ({d.os})
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div>
                <label className="block text-slate-300 font-medium mb-1.5">访问权限</label>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setPermission('view')}
                    className={`flex flex-col items-start gap-1 p-3 rounded-xl border text-left transition ${
                      permission === 'view'
                        ? 'border-foreground/50 bg-secondary text-white'
                        : 'border-slate-700/80 bg-slate-900/70 text-slate-300 hover:border-slate-600'
                    }`}
                  >
                    <span className="inline-flex items-center gap-1.5 font-semibold">
                      <Eye className="w-3.5 h-3.5 text-foreground/90" />
                      仅观看 (只读)
                    </span>
                    <span className="text-[11px] text-slate-400">可看桌面画面，禁止键鼠与文件操作</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setPermission('control')}
                    className={`flex flex-col items-start gap-1 p-3 rounded-xl border text-left transition ${
                      permission === 'control'
                        ? 'border-amber-500 bg-amber-500/15 text-white'
                        : 'border-slate-700/80 bg-slate-900/70 text-slate-300 hover:border-slate-600'
                    }`}
                  >
                    <span className="inline-flex items-center gap-1.5 font-semibold">
                      <MousePointer2 className="w-3.5 h-3.5 text-amber-400" />
                      允许键鼠控制
                    </span>
                    <span className="text-[11px] text-slate-400">允许远程操控桌面，适合协助排障</span>
                  </button>
                </div>
                {permission === 'control' && (
                  <div className="mt-2 flex items-center gap-1.5 text-[11px] text-amber-300/90 bg-amber-500/10 border border-amber-500/30 rounded-lg px-2.5 py-1.5">
                    <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
                    <span>获得此链接的访客在有效期内可操控该设备，可随时在「运维中心」立即吊销。</span>
                  </div>
                )}
              </div>

              <div>
                <label className="block text-slate-300 font-medium mb-1.5">有效时长</label>
                <div className="grid grid-cols-4 gap-1.5">
                  {TTL_OPTIONS.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => setTtlMinutes(opt.value)}
                      className={`py-2 px-2 rounded-xl border font-medium transition ${
                        ttlMinutes === opt.value
                          ? 'border-foreground/50 bg-primary text-primary-foreground'
                          : 'border-slate-700 bg-slate-900 text-slate-300 hover:bg-slate-800'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-3 gap-2.5">
                <div className="col-span-2">
                  <label className="block text-slate-400 mb-1">备注标签（可选）</label>
                  <input
                    value={label}
                    onChange={(e) => setLabel(e.target.value)}
                    placeholder="如：给同事演示 / 远程排障"
                    className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 placeholder-slate-500 focus:border-foreground/40 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-slate-400 mb-1">最大次数（可选）</label>
                  <input
                    type="number"
                    min={1}
                    max={100}
                    value={maxUses}
                    onChange={(e) => setMaxUses(e.target.value)}
                    placeholder="不限"
                    className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 placeholder-slate-500 focus:border-foreground/40 focus:outline-none"
                  />
                </div>
              </div>

              {error && (
                <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-rose-300">
                  {error}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="px-4 py-2 rounded-xl border border-slate-700 bg-slate-800 hover:bg-slate-700 text-slate-300 transition"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={submitting || !selectedDeviceId}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-primary hover:bg-primary disabled:opacity-40 text-primary-foreground font-semibold transition"
                >
                  {submitting ? (
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Share2 className="w-3.5 h-3.5" />
                  )}
                  生成分享链接
                </button>
              </div>
            </form>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
};
