import React, { useState, useEffect, useRef } from 'react';
import { Dialog, DialogContent } from '@b1uegrey/ui';
import { X, Copy, Check, RefreshCw, Terminal, Monitor, Cpu, Rocket, Activity, Download } from 'lucide-react';
import { fetchApi } from '../api';
import { DeviceItem, PairCodeResponse } from '../types';

interface Props {
  open: boolean;
  devices: DeviceItem[];
  onClose: () => void;
  onDeployed?: () => void;
}

export const PairDeviceModal: React.FC<Props> = ({ open, devices, onClose, onDeployed }) => {
  const [modeTab, setModeTab] = useState<'oneliner' | 'ssh'>('oneliner');

  // One-liner state
  const [groupName, setGroupName] = useState('默认分组');
  const [customSlug, setCustomSlug] = useState('');
  const [asService, setAsService] = useState(true);
  const [pairData, setPairData] = useState<PairCodeResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [osTab, setOsTab] = useState<'windows' | 'macos' | 'linux'>('linux');
  const [copiedKey, setCopiedKey] = useState('');

  // SSH one-click deploy state
  const [sshHost, setSshHost] = useState('');
  const [sshPort, setSshPort] = useState(22);
  const [sshUser, setSshUser] = useState('root');
  const [sshPass, setSshPass] = useState('');
  const [sshKey, setSshKey] = useState('');
  const [usePrivKey, setUsePrivKey] = useState(false);
  const [sshDevName, setSshDevName] = useState('');
  const [sshSlug, setSshSlug] = useState('');
  const [jumpDeviceId, setJumpDeviceId] = useState('');
  const [probeMsg, setProbeMsg] = useState('');
  const [probing, setProbing] = useState(false);
  const [deploying, setDeploying] = useState(false);
  const [deployLogs, setDeployLogs] = useState<string[]>([]);
  const [deployStatus, setDeployStatus] = useState<'idle' | 'ok' | 'fail'>('idle');
  const logBoxRef = useRef<HTMLDivElement | null>(null);
  const deployAbortRef = useRef<AbortController | null>(null);
  const pairDataRef = useRef<PairCodeResponse | null>(null);
  pairDataRef.current = pairData;

  const onlineDevices = devices.filter((d) => d.online);

  const generateCode = async () => {
    setLoading(true);
    setError('');
    try {
      const res = await fetchApi<PairCodeResponse>('/api/devices/pair-code', {
        method: 'POST',
        body: JSON.stringify({
          group_name: groupName,
          slug: customSlug.trim(),
          service: true,
        }),
      });
      setPairData(res);
    } catch (e: any) {
      setError(e.message || '生成配对码失败');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open && modeTab === 'oneliner' && !pairDataRef.current) {
      generateCode();
    }
    if (!open) {
      deployAbortRef.current?.abort();
      deployAbortRef.current = null;
      setPairData(null);
      setCopiedKey('');
      setDeployLogs([]);
      setDeployStatus('idle');
      setProbeMsg('');
    }
  }, [open, modeTab]);

  useEffect(() => {
    return () => {
      deployAbortRef.current?.abort();
      deployAbortRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (logBoxRef.current) {
      logBoxRef.current.scrollTop = logBoxRef.current.scrollHeight;
    }
  }, [deployLogs]);

  if (!open) return null;

  const activeCmd = pairData
    ? osTab === 'windows'
      ? asService
        ? pairData.commands.windows
        : pairData.commands.windows_fg
      : asService
      ? pairData.commands[osTab]
      : pairData.commands.unix_fg
    : '';

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(''), 1800);
    } catch {}
  };

  const handleProbe = async () => {
    if (!sshHost.trim()) return;
    setProbing(true);
    setProbeMsg('');
    try {
      const res = await fetchApi<any>('/api/devices/ssh-probe', {
        method: 'POST',
        body: JSON.stringify({ host: sshHost.trim(), port: sshPort }),
      });
      if (res.open) {
        setProbeMsg(`✅ 端口可达 (${res.latency_ms}ms)${res.banner ? ` · ${res.banner}` : ''}`);
      } else {
        setProbeMsg(`❌ 不可达: ${res.error || '连接超时'}（若为局域网内网 IP，请在下方选择已在线的内网跳板设备）`);
      }
    } catch (e: any) {
      setProbeMsg(`❌ ${e.message}`);
    } finally {
      setProbing(false);
    }
  };

  const handleSSHDeploy = async (e: React.FormEvent) => {
    e.preventDefault();
    deployAbortRef.current?.abort();
    const ctrl = new AbortController();
    deployAbortRef.current = ctrl;

    setDeploying(true);
    setDeployStatus('idle');
    setDeployLogs(['[Control] 正在签发一次性配对码并下发 SSH 部署任务...']);

    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      const ssoToken = sessionStorage.getItem('sso_token') || localStorage.getItem('cf_remote_sso_token');
      if (ssoToken) headers['Authorization'] = `Bearer ${ssoToken}`;

      const res = await fetch('/api/devices/ssh-deploy', {
        method: 'POST',
        credentials: 'include',
        headers,
        signal: ctrl.signal,
        body: JSON.stringify({
          host: sshHost.trim(),
          port: sshPort,
          username: sshUser.trim(),
          password: usePrivKey ? '' : sshPass,
          private_key: usePrivKey ? sshKey : '',
          device_name: sshDevName.trim(),
          slug: sshSlug.trim(),
          group_name: groupName.trim() || '默认分组',
          autostart: asService,
          jump_device_id: jumpDeviceId,
        }),
      });

      if (!res.ok || !res.body) {
        const err = (await res.json().catch(() => ({ error: `HTTP ${res.status}` }))) as { error?: string };
        setDeployLogs((prev) => [...prev, `[ERROR] ${err.error || '部署请求失败'}`]);
        setDeployStatus('fail');
        setDeploying(false);
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done || ctrl.signal.aborted) break;
        buf += decoder.decode(value, { stream: true });
        const events = buf.split('\n\n');
        buf = events.pop() || '';
        for (const ev of events) {
          const lines = ev.split('\n');
          let evType = 'log';
          let dataStr = '';
          for (const l of lines) {
            if (l.startsWith('event:')) evType = l.slice(6).trim();
            if (l.startsWith('data:')) dataStr += l.slice(5).trim();
          }
          if (!dataStr) continue;
          try {
            const parsed = JSON.parse(dataStr);
            if (evType === 'log' && parsed.line) {
              setDeployLogs((prev) => [...prev, parsed.line]);
            } else if (evType === 'done') {
              setDeployStatus(parsed.ok ? 'ok' : 'fail');
              setDeployLogs((prev) => [...prev, parsed.ok ? `✅ ${parsed.message}` : `❌ ${parsed.message}`]);
              if (parsed.ok) onDeployed?.();
            }
          } catch {}
        }
      }
    } catch (e: any) {
      if (e?.name === 'AbortError' || ctrl.signal.aborted) return;
      setDeployLogs((prev) => [...prev, `[ERROR] ${e.message}`]);
      setDeployStatus('fail');
    } finally {
      if (deployAbortRef.current === ctrl) {
        deployAbortRef.current = null;
      }
      setDeploying(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        hideCloseButton
        className="w-full max-w-2xl max-h-[90vh] flex flex-col p-0 gap-0 rounded-2xl border border-border bg-card shadow-2xl overflow-hidden"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-800 shrink-0">
          <div>
            <h3 className="text-base font-semibold text-white">自动化添加新设备</h3>
            <p className="text-xs text-slate-400 mt-0.5">
              支持零本地文件「一行命令在线安装」或直接输入 SSH 信息远程自动部署
            </p>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Mode Tabs */}
        <div className="px-5 pt-3.5 pb-0 flex items-center gap-2 border-b border-slate-800 shrink-0">
          <button
            onClick={() => setModeTab('oneliner')}
            className={`inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium border-b-2 transition ${
              modeTab === 'oneliner'
                ? 'border-foreground/50 text-foreground/90'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <Terminal className="w-3.5 h-3.5" />
            一行命令在线安装（零本地文件）
          </button>
          <button
            onClick={() => setModeTab('ssh')}
            className={`inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium border-b-2 transition ${
              modeTab === 'ssh'
                ? 'border-emerald-500 text-emerald-300'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <Rocket className="w-3.5 h-3.5" />
            SSH 一键远程部署（公网 / 内网跳板）
          </button>
        </div>

        <div className="p-5 overflow-y-auto flex-1 space-y-4">
          {modeTab === 'oneliner' ? (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs text-slate-400 mb-1">设备分组</label>
                  <input
                    value={groupName}
                    onChange={(e) => setGroupName(e.target.value)}
                    placeholder="默认分组"
                    className="w-full rounded-lg border border-slate-700 bg-slate-900/90 px-3 py-1.5 text-xs text-slate-100 focus:border-foreground/40 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-400 mb-1">专属域名前缀（可选）</label>
                  <div className="flex items-center rounded-lg border border-slate-700 bg-slate-900/90 overflow-hidden">
                    <span className="px-2 text-[11px] text-slate-500 bg-slate-950/60 py-1.5">r-</span>
                    <input
                      value={customSlug}
                      onChange={(e) => setCustomSlug(e.target.value)}
                      placeholder="macmini"
                      className="w-full bg-transparent px-2 py-1.5 text-xs text-slate-100 focus:outline-none"
                    />
                  </div>
                </div>
                <div className="flex items-end">
                  <button
                    onClick={generateCode}
                    disabled={loading}
                    className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs border border-slate-700 transition"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
                    刷新配对码
                  </button>
                </div>
              </div>

              {/* Background Service Toggle (EdgeNet style) */}
              <div className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-900/60 px-3.5 py-2.5">
                <div>
                  <div className="text-xs font-medium text-slate-200">安装为开机自启后台服务（推荐）</div>
                  <div className="text-[11px] text-slate-400 mt-0.5">
                    {asService
                      ? '自动下载并注册 Linux systemd / macOS LaunchAgent / Windows 桌面计划任务，关窗口不掉线'
                      : '下载后仅在前台临时运行，终端按 Ctrl+C 即停止'}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setAsService((v) => !v)}
                  className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                    asService ? 'bg-emerald-500' : 'bg-slate-700'
                  }`}
                >
                  <span
                    className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform ${
                      asService ? 'translate-x-4' : 'translate-x-1'
                    }`}
                  />
                </button>
              </div>

              {error && (
                <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                  {error}
                </div>
              )}

              {pairData && (
                <>
                  <div className="flex items-center justify-between rounded-xl border border-border bg-secondary px-4 py-3">
                    <div>
                      <div className="text-[11px] text-foreground/90/80">一次性配对码（15 分钟有效）</div>
                      <div className="font-mono text-2xl font-bold tracking-[0.25em] text-foreground/90 mt-0.5">
                        {pairData.code}
                      </div>
                    </div>
                    <div className="text-right text-[11px] text-slate-400">
                      <div>自动从双源下载对应架构二进制</div>
                      <div className="text-slate-500 mt-0.5">ECS 极速缓存 → GitHub Releases 兜底</div>
                    </div>
                  </div>

                  <div>
                    <div className="flex items-center gap-2 mb-2">
                      {(
                        [
                          { id: 'linux', label: 'Linux / NAS', icon: Terminal },
                          { id: 'macos', label: 'macOS', icon: Cpu },
                          { id: 'windows', label: 'Windows (PowerShell)', icon: Monitor },
                        ] as const
                      ).map((t) => {
                        const Icon = t.icon;
                        return (
                          <button
                            key={t.id}
                            onClick={() => setOsTab(t.id)}
                            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition ${
                              osTab === t.id ? 'bg-primary text-primary-foreground' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                            }`}
                          >
                            <Icon className="w-3.5 h-3.5" />
                            {t.label}
                          </button>
                        );
                      })}
                    </div>

                    <div className="relative rounded-xl border border-slate-700/80 bg-background p-3.5 pr-12 font-mono text-xs text-emerald-300 break-all leading-relaxed">
                      {activeCmd}
                      <button
                        onClick={() => copyText('main', activeCmd)}
                        title="复制一键安装命令"
                        className="absolute top-2.5 right-2.5 p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 transition"
                      >
                        {copiedKey === 'main' ? (
                          <Check className="w-4 h-4 text-emerald-400" />
                        ) : (
                          <Copy className="w-4 h-4" />
                        )}
                      </button>
                    </div>

                    {asService && (
                      <div className="mt-3 space-y-1.5">
                        <div className="text-[11px] text-slate-400">后台服务快捷管理命令（点击复制）：</div>
                        <div className="flex flex-wrap gap-1.5">
                          {[
                            { k: 'st', label: '查看状态', cmd: 'remote-agent service status' },
                            { k: 'lg', label: '查看日志', cmd: 'remote-agent service logs' },
                            { k: 'sp', label: '停止服务', cmd: 'remote-agent service stop' },
                            { k: 'rm', label: '彻底卸载', cmd: 'remote-agent service remove' },
                          ].map((a) => (
                            <button
                              key={a.k}
                              onClick={() => copyText(a.k, a.cmd)}
                              className="px-2.5 py-1 rounded-lg bg-slate-800/80 hover:bg-slate-700 text-[11px] text-slate-300 border border-slate-700/80 transition"
                            >
                              {copiedKey === a.k ? '✓ 已复制' : a.label}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Manual binary downloads */}
                    <div className="mt-3 pt-3 border-t border-slate-800/80 flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
                      <Download className="w-3.5 h-3.5" />
                      <span>手动下载：</span>
                      {[
                        { label: 'Win amd64', file: 'remote-agent-windows-amd64.exe' },
                        { label: 'Linux amd64', file: 'remote-agent-linux-amd64' },
                        { label: 'Linux arm64', file: 'remote-agent-linux-arm64' },
                        { label: 'macOS arm64', file: 'remote-agent-darwin-arm64' },
                        { label: 'macOS amd64', file: 'remote-agent-darwin-amd64' },
                      ].map((b) => (
                        <a
                          key={b.file}
                          href={`/dl/${b.file}`}
                          className="px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-foreground/90 transition"
                        >
                          {b.label}
                        </a>
                      ))}
                    </div>
                  </div>
                </>
              )}
            </>
          ) : (
            <form onSubmit={handleSSHDeploy} className="space-y-3.5">
              <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                <div className="sm:col-span-2">
                  <label className="block text-xs text-slate-400 mb-1">目标主机 IP / 域名 *</label>
                  <input
                    required
                    value={sshHost}
                    onChange={(e) => setSshHost(e.target.value)}
                    placeholder="公网 IP 或局域网 IP 如 192.168.68.97"
                    className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-white focus:border-emerald-500 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-400 mb-1">SSH 端口</label>
                  <input
                    type="number"
                    value={sshPort}
                    onChange={(e) => setSshPort(Number(e.target.value) || 22)}
                    className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-white focus:border-emerald-500 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-400 mb-1">用户名 *</label>
                  <input
                    required
                    value={sshUser}
                    onChange={(e) => setSshUser(e.target.value)}
                    placeholder="root"
                    className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-white focus:border-emerald-500 focus:outline-none"
                  />
                </div>
              </div>

              {/* Deployment exit selector: ECS Direct or LAN Jump-Host */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-slate-400 mb-1">部署出口节点</label>
                  <select
                    value={jumpDeviceId}
                    onChange={(e) => setJumpDeviceId(e.target.value)}
                    className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-white focus:border-emerald-500 focus:outline-none"
                  >
                    <option value="">国内主 ECS 直连（适合公网 IP / FRP 映射）</option>
                    {onlineDevices.map((d) => (
                      <option key={d.id} value={d.id}>
                        ⚡ 内网跳板：{d.name} ({d.ip_local})
                      </option>
                    ))}
                  </select>
                </div>
                <div className="flex items-end gap-2">
                  <button
                    type="button"
                    disabled={probing || !sshHost.trim() || Boolean(jumpDeviceId)}
                    onClick={handleProbe}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-700 bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-xs text-slate-200 transition"
                  >
                    <Activity className={`w-3.5 h-3.5 ${probing ? 'animate-spin' : ''}`} />
                    测试公网端口连通
                  </button>
                </div>
              </div>

              {probeMsg && (
                <div className="rounded-lg border border-slate-700 bg-slate-900/80 px-3 py-2 text-xs text-slate-200">
                  {probeMsg}
                </div>
              )}

              <div className="flex items-center gap-4 text-xs text-slate-400">
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input type="radio" checked={!usePrivKey} onChange={() => setUsePrivKey(false)} /> SSH 密码
                </label>
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input type="radio" checked={usePrivKey} onChange={() => setUsePrivKey(true)} /> SSH 私钥
                </label>
                <span className="text-[11px] text-emerald-400/80 ml-auto">🔒 凭证仅内存瞬时使用，绝不入库</span>
              </div>

              {!usePrivKey ? (
                <input
                  type="password"
                  required
                  value={sshPass}
                  onChange={(e) => setSshPass(e.target.value)}
                  placeholder="输入 SSH 登录密码"
                  className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white focus:border-emerald-500 focus:outline-none"
                />
              ) : (
                <textarea
                  rows={3}
                  required
                  value={sshKey}
                  onChange={(e) => setSshKey(e.target.value)}
                  placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                  className="w-full rounded-lg border border-slate-700 bg-slate-900 p-2 text-xs font-mono text-white focus:border-emerald-500 focus:outline-none"
                />
              )}

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs text-slate-400 mb-1">设备显示名称（可选）</label>
                  <input
                    value={sshDevName}
                    onChange={(e) => setSshDevName(e.target.value)}
                    placeholder="默认读取主机名"
                    className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-white"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-400 mb-1">专属域名 r-前缀（可选）</label>
                  <input
                    value={sshSlug}
                    onChange={(e) => setSshSlug(e.target.value)}
                    placeholder="例如 nas / macmini"
                    className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-white"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-400 mb-1">分组</label>
                  <input
                    value={groupName}
                    onChange={(e) => setGroupName(e.target.value)}
                    className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-white"
                  />
                </div>
              </div>

              <button
                type="submit"
                disabled={deploying}
                className="w-full inline-flex items-center justify-center gap-2 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-sm font-medium transition"
              >
                <Rocket className="w-4 h-4" />
                {deploying ? '正在远程自动安装并配对中...' : '立即 SSH 一键部署客户端'}
              </button>

              {deployLogs.length > 0 && (
                <div
                  ref={logBoxRef}
                  className={`rounded-xl border p-3 font-mono text-[11px] leading-relaxed max-h-48 overflow-y-auto space-y-0.5 bg-background ${
                    deployStatus === 'ok'
                      ? 'border-emerald-500/40 text-emerald-300'
                      : deployStatus === 'fail'
                      ? 'border-rose-500/40 text-rose-300'
                      : 'border-slate-700 text-slate-300'
                  }`}
                >
                  {deployLogs.map((line, i) => (
                    <div key={i} className="whitespace-pre-wrap break-all">
                      {line}
                    </div>
                  ))}
                </div>
              )}
            </form>
          )}
        </div>

        <div className="px-5 py-3 border-t border-slate-800 bg-slate-900/40 flex justify-end shrink-0">
          <button
            onClick={onClose}
            className="px-4 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium transition"
          >
            关闭
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
};
