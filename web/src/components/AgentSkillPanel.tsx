import React, { useCallback, useEffect, useState } from 'react';
import {
  Bot,
  KeyRound,
  Copy,
  Check,
  Download,
  Terminal,
  Trash2,
  ShieldAlert,
  Sparkles,
  RefreshCw,
  Clock,
  Lock,
} from 'lucide-react';
import { ApiTokenItem } from '../types';
import { fetchApi } from '../api';

interface Props {
  onToast?: (msg: string) => void;
}

const SCOPE_OPTIONS = [
  {
    id: 'devices:read',
    label: '读取所有设备与硬件状态',
    desc: '列出设备、在线状态、CPU/内存/GPU 硬件遥测、内网 IP 与端口信息（必选）',
    required: true,
    warn: false,
  },
  {
    id: 'devices:exec',
    label: '跨网在任意在线设备执行命令',
    desc: '允许 AI Agent 通过安全通道在你的任意在线设备运行非交互式 Shell 命令',
    required: false,
    warn: false,
  },
  {
    id: 'creds:read',
    label: '读取云端加密 SSH / RDP / VNC 密码',
    desc: '高权限警告：开启后持有此 Token 的 Agent 可解密读取你在 D1 中托管的设备账密，请仅在完全受信任的本机启用',
    required: false,
    warn: true,
  },
] as const;

function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function formatTs(ts: number): string {
  if (!ts) return '从未使用';
  return new Date(ts).toLocaleString();
}

function scopeBadgeCls(scope: string): string {
  if (scope === 'creds:read') return 'border-amber-500/40 bg-amber-500/15 text-amber-300';
  if (scope === 'devices:exec') return 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300';
  return 'border-border bg-secondary text-foreground/90';
}

export const AgentSkillPanel: React.FC<Props> = ({ onToast }) => {
  const [tokens, setTokens] = useState<ApiTokenItem[]>([]);
  const [loadingTokens, setLoadingTokens] = useState(false);

  // Create token form state
  const [tokenName, setTokenName] = useState('Antigravity 本机');
  const [expiresDays, setExpiresDays] = useState<number>(90);
  const [selectedScopes, setSelectedScopes] = useState<string[]>(['devices:read', 'devices:exec']);
  const [creating, setCreating] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  // Newly minted one-time token
  const [mintedToken, setMintedToken] = useState<string>('');
  const [mintedName, setMintedName] = useState<string>('');
  const [copiedMinted, setCopiedMinted] = useState(false);

  // Skill generation state
  const [embedToken, setEmbedToken] = useState<boolean>(false);
  const [skillMd, setSkillMd] = useState<string>('');
  const [loadingSkill, setLoadingSkill] = useState(false);
  const [skillError, setSkillError] = useState('');
  const [installShell, setInstallShell] = useState<'powershell' | 'bash'>('powershell');
  const [copiedSkill, setCopiedSkill] = useState(false);
  const [copiedInstall, setCopiedInstall] = useState(false);

  const loadTokens = useCallback(async () => {
    setLoadingTokens(true);
    try {
      const res = await fetchApi<{ tokens?: ApiTokenItem[] }>('/api/tokens');
      setTokens(Array.isArray(res?.tokens) ? res.tokens : []);
    } catch (e: any) {
      onToast?.(e?.message || '加载 API Token 列表失败');
    } finally {
      setLoadingTokens(false);
    }
  }, [onToast]);

  const generateSkill = useCallback(
    async (opts?: { token?: string; embed?: boolean; scopes?: string[] }) => {
      const useEmbed = opts?.embed !== undefined ? opts.embed : embedToken;
      const plainTok = opts?.token !== undefined ? opts.token : mintedToken;
      const scopes = opts?.scopes || selectedScopes;

      setLoadingSkill(true);
      setSkillError('');
      try {
        const body: Record<string, unknown> = {
          embed_token: Boolean(useEmbed && plainTok),
          scopes,
        };
        if (useEmbed && plainTok) {
          body.token = plainTok;
        }
        const res = await fetchApi<{ skill_md?: string; markdown?: string; content?: string }>(
          '/api/tokens/skill',
          {
            method: 'POST',
            body: JSON.stringify(body),
          }
        );
        const md = res?.skill_md || res?.markdown || res?.content || '';
        setSkillMd(md);
      } catch (e: any) {
        setSkillError(e?.message || '生成 SKILL.md 失败');
      } finally {
        setLoadingSkill(false);
      }
    },
    [embedToken, mintedToken, selectedScopes]
  );

  useEffect(() => {
    loadTokens();
    generateSkill({ embed: false, token: '' });
  }, []);

  const toggleScope = (scopeId: string, required: boolean) => {
    if (required) return;
    setSelectedScopes((prev) =>
      prev.includes(scopeId) ? prev.filter((s) => s !== scopeId) : [...prev, scopeId]
    );
  };

  const handleCreateAndBuild = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = tokenName.trim() || 'AI Agent Token';
    const scopes = Array.from(new Set(['devices:read', ...selectedScopes]));
    setCreating(true);
    try {
      const res = await fetchApi<{
        token?: string;
        plain_token?: string;
        item?: ApiTokenItem;
      }>('/api/tokens', {
        method: 'POST',
        body: JSON.stringify({
          name: cleanName,
          scopes,
          expires_in_days: expiresDays > 0 ? expiresDays : 0,
        }),
      });
      const plain = res?.token || res?.plain_token || '';
      if (!plain) {
        throw new Error('服务端未返回新生成的 Token');
      }
      setMintedToken(plain);
      setMintedName(cleanName);
      setEmbedToken(true);
      onToast?.('已生成 Personal Access Token 并自动构建 SKILL.md');
      await Promise.all([
        loadTokens(),
        generateSkill({ token: plain, embed: true, scopes }),
      ]);
    } catch (err: any) {
      onToast?.(err?.message || '创建 Token 失败');
    } finally {
      setCreating(false);
    }
  };

  const handleRevoke = async (item: ApiTokenItem) => {
    if (!window.confirm(`确定吊销 Token「${item.name}」(${item.token_prefix}...) 吗？吊销后使用该凭据的 AI Agent 将立即失效。`)) {
      return;
    }
    setRevokingId(item.id);
    try {
      await fetchApi(`/api/tokens/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
      onToast?.(`已吊销 Token「${item.name}」`);
      await loadTokens();
    } catch (err: any) {
      onToast?.(err?.message || '吊销 Token 失败');
    } finally {
      setRevokingId(null);
    }
  };

  const handleToggleEmbed = async (nextEmbed: boolean) => {
    if (nextEmbed && !mintedToken) {
      onToast?.('请先在上方生成一个新 Token 才能内嵌到 SKILL.md（已有 Token 出于安全原因无法再次明文查看）');
      return;
    }
    setEmbedToken(nextEmbed);
    await generateSkill({ embed: nextEmbed, token: nextEmbed ? mintedToken : '' });
  };

  const handleCopySkill = async () => {
    if (!skillMd) return;
    try {
      await navigator.clipboard.writeText(skillMd);
      setCopiedSkill(true);
      onToast?.('已复制 SKILL.md 内容');
      setTimeout(() => setCopiedSkill(false), 1800);
    } catch {}
  };

  const handleDownloadSkill = () => {
    if (!skillMd) return;
    const blob = new Blob([skillMd], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'SKILL.md';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    onToast?.('已开始下载 SKILL.md');
  };

  const buildInstallCommand = (): string => {
    if (!skillMd) return '';
    const b64 = utf8ToBase64(skillMd);
    if (installShell === 'powershell') {
      return `$d="$HOME\\.gemini\\config\\skills\\cf-remote-fleet"; New-Item -ItemType Directory -Force -Path $d | Out-Null; [System.IO.File]::WriteAllText("$d\\SKILL.md", [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String("${b64}"))); Write-Host "Installed $d\\SKILL.md"`;
    }
    return `mkdir -p ~/.gemini/config/skills/cf-remote-fleet && printf '%s' '${b64}' | base64 -d > ~/.gemini/config/skills/cf-remote-fleet/SKILL.md && echo "Installed ~/.gemini/config/skills/cf-remote-fleet/SKILL.md"`;
  };

  const handleCopyInstallCmd = async () => {
    const cmd = buildInstallCommand();
    if (!cmd) return;
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedInstall(true);
      onToast?.(`已复制 ${installShell === 'powershell' ? 'PowerShell' : 'Bash'} 一键安装命令`);
      setTimeout(() => setCopiedInstall(false), 1800);
    } catch {}
  };

  return (
    <div className="space-y-6">
      {/* Banner Header */}
      <div className="rounded-2xl border border-border bg-gradient-to-r from-card via-background to-background p-5 flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="flex items-start gap-3.5">
          <div className="w-11 h-11 rounded-2xl bg-secondary border border-border text-foreground/90 flex items-center justify-center shrink-0">
            <Bot className="w-5 h-5" />
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="text-base font-semibold text-white">AI Agent 跨设备集群调度 & Skill 中心</h2>
              <span className="px-2 py-0.5 rounded-full bg-secondary border border-border text-[10px] font-medium text-foreground/90">
                Personal Access Token
              </span>
            </div>
            <p className="text-xs text-slate-400 mt-1 leading-relaxed">
              为 Antigravity / Claude Code / OpenClaw 等 AI Agent 签发细粒度 <code className="text-foreground/90">cfr_pat_...</code> 凭据，并一键生成可直接安装的 <code className="text-emerald-300">SKILL.md</code>，让 AI 跨公网查看设备硬件、执行远程命令与编排多机任务。
            </p>
          </div>
        </div>
        <button
          onClick={loadTokens}
          disabled={loadingTokens}
          className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-slate-700 bg-slate-800/80 hover:bg-slate-700 text-xs text-slate-200 shrink-0 transition"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loadingTokens ? 'animate-spin' : ''}`} />
          刷新列表
        </button>
      </div>

      {/* Section 1: Personal Access Token Management */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        {/* Create Token Form */}
        <form
          onSubmit={handleCreateAndBuild}
          className="lg:col-span-5 rounded-2xl border border-slate-800 bg-card p-5 space-y-4"
        >
          <div className="flex items-center gap-2 text-sm font-semibold text-white">
            <KeyRound className="w-4 h-4 text-foreground/90" />
            签发新 Personal Access Token
          </div>

          <div className="space-y-3">
            <div>
              <label className="block text-xs text-slate-300 mb-1">Token 备注名称</label>
              <input
                type="text"
                required
                value={tokenName}
                onChange={(e) => setTokenName(e.target.value)}
                placeholder="例如：Antigravity 本机 / Mac mini 工作站"
                className="w-full rounded-xl bg-slate-950 border border-slate-700 px-3 py-2 text-xs text-white focus:border-foreground/40 focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs text-slate-300 mb-1">有效期</label>
              <div className="grid grid-cols-4 gap-1.5">
                {[
                  { days: 0, label: '永不过期' },
                  { days: 30, label: '30天' },
                  { days: 90, label: '90天' },
                  { days: 365, label: '365天' },
                ].map((opt) => (
                  <button
                    key={opt.days}
                    type="button"
                    onClick={() => setExpiresDays(opt.days)}
                    className={`py-1.5 rounded-lg border text-xs font-medium transition ${
                      expiresDays === opt.days
                        ? 'bg-primary border-foreground/50 text-primary-foreground'
                        : 'bg-slate-900 border-slate-700/80 text-slate-300 hover:bg-slate-800'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-2">
              <label className="block text-xs text-slate-300">授权范围 (Scopes)</label>
              {SCOPE_OPTIONS.map((sc) => {
                const checked = selectedScopes.includes(sc.id);
                return (
                  <label
                    key={sc.id}
                    className={`flex items-start gap-2.5 rounded-xl border p-2.5 cursor-pointer transition ${
                      checked
                        ? sc.warn
                          ? 'border-amber-500/50 bg-amber-500/10'
                          : 'border-border bg-secondary'
                        : 'border-slate-800 bg-slate-950/60 hover:border-slate-700'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={sc.required}
                      onChange={() => toggleScope(sc.id, sc.required)}
                      className="mt-0.5 rounded border-slate-600 bg-slate-900 text-foreground/90"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="font-mono text-[11px] font-semibold text-white">{sc.id}</span>
                        <span className="text-[11px] text-slate-300">· {sc.label}</span>
                      </div>
                      <p
                        className={`text-[10px] mt-0.5 leading-relaxed ${
                          sc.warn ? 'text-amber-300/90' : 'text-slate-400'
                        }`}
                      >
                        {sc.warn && <ShieldAlert className="w-3 h-3 inline mr-1 -mt-0.5 text-amber-400" />}
                        {sc.desc}
                      </p>
                    </div>
                  </label>
                );
              })}
            </div>
          </div>

          <button
            type="submit"
            disabled={creating}
            className="w-full inline-flex items-center justify-center gap-2 py-2.5 px-4 rounded-xl bg-primary hover:bg-primary disabled:opacity-50 text-primary-foreground text-xs font-semibold shadow-lg shadow-sm transition"
          >
            <Sparkles className="w-4 h-4" />
            {creating ? '正在生成 Token 并构建 Skill...' : '生成 Token 并构建 Skill'}
          </button>

          {/* Newly Minted Token One-Time Display */}
          {mintedToken && (
            <div className="rounded-xl border border-emerald-500/45 bg-emerald-500/10 p-3.5 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-emerald-300 flex items-center gap-1.5">
                  <Lock className="w-3.5 h-3.5" />
                  新 Token 已签发（{mintedName}）
                </span>
                <button
                  type="button"
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(mintedToken);
                      setCopiedMinted(true);
                      onToast?.('已复制 Personal Access Token');
                      setTimeout(() => setCopiedMinted(false), 1800);
                    } catch {}
                  }}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-medium"
                >
                  {copiedMinted ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                  {copiedMinted ? '已复制' : '复制 Token'}
                </button>
              </div>
              <div className="rounded-lg bg-slate-950/90 border border-emerald-500/30 px-2.5 py-2 font-mono text-[11px] text-emerald-300 break-all select-all">
                {mintedToken}
              </div>
              <div className="text-[10px] text-amber-300 flex items-center gap-1">
                <ShieldAlert className="w-3 h-3 shrink-0" />
                出于安全考虑，完整 Token 仅展示这一次（数据库只存哈希），刷新页面后无法再次查看！
              </div>
            </div>
          )}
        </form>

        {/* Active Tokens Table */}
        <div className="lg:col-span-7 rounded-2xl border border-slate-800 bg-card overflow-hidden flex flex-col">
          <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between">
            <div className="text-sm font-semibold text-white">
              已签发的活跃 Token ({tokens.length})
            </div>
            <span className="text-[11px] text-slate-500">支持随时吊销，毫秒级生效</span>
          </div>

          <div className="flex-1 overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-900/70 text-slate-400 border-b border-slate-800">
                <tr>
                  <th className="px-4 py-2.5">名称 / 前缀</th>
                  <th className="px-4 py-2.5">权限 Scopes</th>
                  <th className="px-4 py-2.5">最近使用 / 过期</th>
                  <th className="px-4 py-2.5 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {tokens.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="px-4 py-10 text-center text-slate-500">
                      {loadingTokens ? '正在加载 Token 列表...' : '暂无活跃 API Token，请在左侧生成第一个 Token'}
                    </td>
                  </tr>
                ) : (
                  tokens.map((t) => {
                    const isExpired = t.expires_at > 0 && t.expires_at < Date.now();
                    return (
                      <tr key={t.id} className="hover:bg-slate-800/30">
                        <td className="px-4 py-3">
                          <div className="font-medium text-slate-100">{t.name}</div>
                          <div className="font-mono text-[11px] text-slate-400 mt-0.5">
                            {t.token_prefix}••••••••
                          </div>
                        </td>
                        <td className="px-4 py-3">
                          <div className="flex flex-wrap gap-1">
                            {(t.scopes || []).map((sc) => (
                              <span
                                key={sc}
                                className={`px-1.5 py-0.5 rounded border font-mono text-[10px] ${scopeBadgeCls(sc)}`}
                              >
                                {sc}
                              </span>
                            ))}
                          </div>
                        </td>
                        <td className="px-4 py-3 text-[11px] text-slate-400 space-y-0.5">
                          <div className="flex items-center gap-1">
                            <Clock className="w-3 h-3 text-slate-500 shrink-0" />
                            <span>{formatTs(t.last_used_at)}</span>
                          </div>
                          <div>
                            {t.expires_at > 0 ? (
                              <span className={isExpired ? 'text-rose-400 font-medium' : 'text-slate-500'}>
                                {isExpired ? '已过期 · ' : '过期于 '}
                                {new Date(t.expires_at).toLocaleDateString()}
                              </span>
                            ) : (
                              <span className="text-emerald-400/80">永不过期</span>
                            )}
                          </div>
                        </td>
                        <td className="px-4 py-3 text-right">
                          <button
                            disabled={revokingId === t.id}
                            onClick={() => handleRevoke(t)}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 hover:bg-rose-500/20 disabled:opacity-40 text-rose-300 text-[11px] font-medium transition"
                          >
                            <Trash2 className="w-3 h-3" />
                            {revokingId === t.id ? '吊销中' : '吊销'}
                          </button>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {/* Section 2: One-Click SKILL.md Generator */}
      <div className="rounded-2xl border border-slate-800 bg-card p-5 space-y-4">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-white flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-foreground/90" />
              一键生成 AI Agent <code className="text-foreground/90">SKILL.md</code>
            </h3>
            <p className="text-xs text-slate-400 mt-0.5">
              包含完整 API 端点、当前在线设备目录与安全执行规范，安装后 AI Agent 即可直接跨网调度你的全部受管主机。
            </p>
          </div>

          <div className="inline-flex rounded-xl bg-slate-900 p-1 border border-slate-800 text-xs shrink-0">
            <button
              type="button"
              onClick={() => handleToggleEmbed(true)}
              className={`px-3 py-1.5 rounded-lg font-medium transition ${
                embedToken && mintedToken
                  ? 'bg-emerald-600 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              内嵌本次 Token 到 Skill
            </button>
            <button
              type="button"
              onClick={() => handleToggleEmbed(false)}
              className={`px-3 py-1.5 rounded-lg font-medium transition ${
                !embedToken || !mintedToken
                  ? 'bg-primary text-primary-foreground'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              使用环境变量 $CF_REMOTE_API_TOKEN
            </button>
          </div>
        </div>

        {/* Action Toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={!skillMd}
              onClick={handleCopySkill}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-primary hover:bg-primary disabled:opacity-40 text-primary-foreground text-xs font-medium transition"
            >
              {copiedSkill ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              {copiedSkill ? '已复制 SKILL.md' : '复制 SKILL.md'}
            </button>

            <button
              type="button"
              disabled={!skillMd}
              onClick={handleDownloadSkill}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-slate-700 bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-100 text-xs font-medium transition"
            >
              <Download className="w-3.5 h-3.5" />
              下载 SKILL.md
            </button>

            <div className="inline-flex items-center rounded-xl border border-border bg-secondary overflow-hidden">
              <select
                value={installShell}
                onChange={(e) => setInstallShell(e.target.value as 'powershell' | 'bash')}
                className="bg-transparent px-2.5 py-2 text-xs text-foreground/90 border-r border-border focus:outline-none"
              >
                <option value="powershell" className="bg-slate-900">
                  PowerShell
                </option>
                <option value="bash" className="bg-slate-900">
                  Bash / macOS / Linux
                </option>
              </select>
              <button
                type="button"
                disabled={!skillMd}
                onClick={handleCopyInstallCmd}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 hover:bg-secondary disabled:opacity-40 text-foreground/90 text-xs font-medium transition"
                title="复制一键写入 ~/.gemini/config/skills/cf-remote-fleet/SKILL.md 的命令"
              >
                {copiedInstall ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Terminal className="w-3.5 h-3.5" />}
                {copiedInstall ? '已复制安装命令' : '复制一键安装命令'}
              </button>
            </div>
          </div>

          <button
            type="button"
            disabled={loadingSkill}
            onClick={() => generateSkill()}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs transition"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingSkill ? 'animate-spin' : ''}`} />
            刷新预览
          </button>
        </div>

        {/* Live Preview Box */}
        <div className="rounded-xl border border-slate-800 bg-slate-950 overflow-hidden">
          <div className="px-3.5 py-2 border-b border-slate-800/80 bg-slate-900/70 flex items-center justify-between text-[11px] text-slate-400 font-mono">
            <span>~/.gemini/config/skills/cf-remote-fleet/SKILL.md</span>
            <span>{skillMd ? `${skillMd.length} chars` : ''}</span>
          </div>
          {loadingSkill ? (
            <div className="p-8 flex items-center justify-center gap-2 text-xs text-slate-400">
              <div className="w-4 h-4 rounded-full border-2 border-foreground border-t-transparent animate-spin" />
              <span>正在生成最新设备拓扑与 SKILL.md...</span>
            </div>
          ) : skillError ? (
            <div className="p-6 text-center text-xs text-rose-300 space-y-2">
              <div>{skillError}</div>
              <button
                type="button"
                onClick={() => generateSkill()}
                className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200"
              >
                重试生成
              </button>
            </div>
          ) : (
            <pre className="p-4 max-h-[420px] overflow-auto font-mono text-[11px] leading-relaxed text-slate-200 whitespace-pre-wrap break-words">
              {skillMd || '暂无预览内容，点击「生成 Token 并构建 Skill」或「刷新预览」获取。'}
            </pre>
          )}
        </div>
      </div>
    </div>
  );
};
