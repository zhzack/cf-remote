import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Terminal,
  Clipboard,
  Bell,
  Share2,
  Play,
  RefreshCw,
  Copy,
  Check,
  Trash2,
  Plus,
  Send,
  ShieldAlert,
  CheckCircle2,
  XCircle,
  Clock,
  Eye,
  MousePointer2,
  Edit3,
  Save,
  X,
  Wrench,
  Activity,
} from 'lucide-react';
import { fetchApi } from '../api';
import {
  AlertEvent,
  AlertRule,
  ClipboardItem,
  DeviceItem,
  FleetTask,
  ShareLinkItem,
} from '../types';

interface Props {
  devices: DeviceItem[];
  onOpenShareModal: (device?: DeviceItem | null) => void;
  shareRefreshSignal?: number;
  onToast?: (msg: string) => void;
}

const PRESET_COMMANDS = [
  { label: '系统负载', cmd: 'uptime' },
  { label: 'GPU 状态', cmd: 'nvidia-smi || rocm-smi || system_profiler SPDisplaysDataType' },
  { label: '磁盘空间', cmd: 'df -h' },
  { label: 'Git 状态', cmd: 'git status -sb' },
  { label: 'Docker 容器', cmd: 'docker ps --format "table {{.Names}}\\t{{.Status}}\\t{{.Ports}}"' },
];

const METRIC_LABELS: Record<AlertRule['metric'], string> = {
  offline: '设备离线告警',
  cpu: 'CPU 使用率 ≥',
  mem: '内存使用率 ≥',
  disk: '磁盘使用率 ≥',
};

const WEBHOOK_LABELS: Record<AlertRule['webhook_type'], string> = {
  feishu: '飞书',
  wecom: '企业微信',
  dingtalk: '钉钉',
  telegram: 'Telegram',
  generic: '通用 JSON',
};

function formatRemaining(expiresAt: number): string {
  const diff = expiresAt - Date.now();
  if (diff <= 0) return '已过期';
  const mins = Math.ceil(diff / 60000);
  if (mins < 60) return `剩余 ${mins} 分钟`;
  const hrs = Math.floor(mins / 60);
  const remM = mins % 60;
  return remM > 0 ? `剩余 ${hrs} 小时 ${remM} 分` : `剩余 ${hrs} 小时`;
}

export const FleetOpsPanel: React.FC<Props> = ({
  devices,
  onOpenShareModal,
  shareRefreshSignal = 0,
  onToast,
}) => {
  const [subTab, setSubTab] = useState<'tasks' | 'clipboard' | 'alerts' | 'shares'>('tasks');
  const [copiedId, setCopiedId] = useState<string>('');

  const onlineDevices = useMemo(() => devices.filter((d) => d.online), [devices]);
  const deviceMap = useMemo(() => {
    const m = new Map<string, DeviceItem>();
    for (const d of devices) m.set(d.id, d);
    return m;
  }, [devices]);
  const groups = useMemo(
    () => Array.from(new Set(onlineDevices.map((d) => d.group_name || '默认分组'))),
    [onlineDevices]
  );

  const copyText = async (id: string, text: string, label = '已复制到剪贴板') => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      onToast?.(label);
      window.setTimeout(() => setCopiedId(''), 1800);
    } catch {
      onToast?.('复制失败');
    }
  };

  // ==================== 1. Parallel Tasks ====================
  const [taskDeviceIds, setTaskDeviceIds] = useState<Set<string>>(new Set());
  const [taskName, setTaskName] = useState('');
  const [taskCmd, setTaskCmd] = useState('');
  const [taskShell, setTaskShell] = useState('');
  const [taskCwd, setTaskCwd] = useState('');
  const [taskTimeout, setTaskTimeout] = useState(30);
  const [runningTask, setRunningTask] = useState(false);
  const [tasks, setTasks] = useState<FleetTask[]>([]);
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [loadingTasks, setLoadingTasks] = useState(false);

  const loadTasks = useCallback(async () => {
    setLoadingTasks(true);
    try {
      const res = await fetchApi<{ tasks: FleetTask[] }>('/api/tasks');
      const list = res.tasks || [];
      setTasks(list);
      setActiveTaskId((cur) => cur || list[0]?.id || null);
    } catch (err: any) {
      onToast?.(err?.message || '加载任务历史失败');
    } finally {
      setLoadingTasks(false);
    }
  }, [onToast]);

  const handleRunTask = async (e: React.FormEvent) => {
    e.preventDefault();
    const ids = Array.from(taskDeviceIds);
    if (ids.length === 0) {
      onToast?.('请至少选择一台在线设备');
      return;
    }
    if (!taskCmd.trim()) {
      onToast?.('请输入要执行的命令');
      return;
    }
    setRunningTask(true);
    try {
      const res = await fetchApi<{ task: FleetTask }>('/api/tasks/run', {
        method: 'POST',
        body: JSON.stringify({
          name: taskName.trim() || undefined,
          cmd: taskCmd.trim(),
          shell: taskShell || undefined,
          cwd: taskCwd.trim() || undefined,
          device_ids: ids,
          timeout_sec: Number(taskTimeout) || 30,
        }),
      });
      if (res.task) {
        setTasks((prev) => [res.task, ...prev.filter((t) => t.id !== res.task.id)]);
        setActiveTaskId(res.task.id);
      }
      onToast?.(`已在 ${ids.length} 台设备上并行执行完成`);
    } catch (err: any) {
      onToast?.(err?.message || '并行执行失败');
    } finally {
      setRunningTask(false);
    }
  };

  const handleDeleteTask = async (id: string) => {
    try {
      await fetchApi(`/api/tasks/${id}`, { method: 'DELETE' });
      setTasks((prev) => prev.filter((t) => t.id !== id));
      if (activeTaskId === id) setActiveTaskId(null);
      onToast?.('任务记录已删除');
    } catch (err: any) {
      onToast?.(err?.message || '删除失败');
    }
  };

  const activeTask = useMemo(
    () => tasks.find((t) => t.id === activeTaskId) || tasks[0] || null,
    [tasks, activeTaskId]
  );

  // ==================== 2. Cross-Device Clipboard ====================
  const [clipEnabled, setClipEnabled] = useState(false);
  const [clipDeviceIds, setClipDeviceIds] = useState<Set<string>>(new Set());
  const [clipHistory, setClipHistory] = useState<ClipboardItem[]>([]);
  const [clipLoading, setClipLoading] = useState(false);
  const [clipSaving, setClipSaving] = useState(false);
  const [pushText, setPushText] = useState('');
  const [pushingClip, setPushingClip] = useState(false);

  const loadClipboard = useCallback(async () => {
    setClipLoading(true);
    try {
      const res = await fetchApi<{
        enabled: boolean;
        device_ids: string[];
        history: ClipboardItem[];
      }>('/api/fleet/clipboard');
      setClipEnabled(Boolean(res.enabled));
      setClipDeviceIds(new Set(res.device_ids || []));
      setClipHistory(res.history || []);
    } catch (err: any) {
      onToast?.(err?.message || '加载跨设备剪贴板失败');
    } finally {
      setClipLoading(false);
    }
  }, [onToast]);

  const saveClipboardSettings = async (nextEnabled = clipEnabled, nextIds = clipDeviceIds) => {
    setClipSaving(true);
    try {
      await fetchApi('/api/fleet/clipboard/settings', {
        method: 'PUT',
        body: JSON.stringify({
          enabled: nextEnabled,
          device_ids: Array.from(nextIds),
        }),
      });
      onToast?.('跨设备剪贴板同步设置已保存');
    } catch (err: any) {
      onToast?.(err?.message || '保存剪贴板设置失败');
    } finally {
      setClipSaving(false);
    }
  };

  const handlePushClipboard = async (textToPush?: string) => {
    const content = (textToPush ?? pushText).trim();
    if (!content) {
      onToast?.('请输入要推送的剪贴板文本');
      return;
    }
    setPushingClip(true);
    try {
      const targetIds = Array.from(clipDeviceIds);
      await fetchApi('/api/fleet/clipboard/push', {
        method: 'POST',
        body: JSON.stringify({
          text: content,
          device_ids: targetIds.length > 0 ? targetIds : undefined,
        }),
      });
      if (textToPush === undefined) setPushText('');
      onToast?.('剪贴板文本已推送到目标设备');
      await loadClipboard();
    } catch (err: any) {
      onToast?.(err?.message || '推送剪贴板失败');
    } finally {
      setPushingClip(false);
    }
  };

  // ==================== 3. Alerts & Health Checks ====================
  const [rules, setRules] = useState<AlertRule[]>([]);
  const [events, setEvents] = useState<AlertEvent[]>([]);
  const [alertsLoading, setAlertsLoading] = useState(false);
  const [checkingNow, setCheckingNow] = useState(false);
  const [testingWebhook, setTestingWebhook] = useState(false);

  const [showRuleForm, setShowRuleForm] = useState(false);
  const [editingRuleId, setEditingRuleId] = useState<string | null>(null);
  const [ruleName, setRuleName] = useState('');
  const [ruleMetric, setRuleMetric] = useState<AlertRule['metric']>('offline');
  const [ruleThreshold, setRuleThreshold] = useState(85);
  const [ruleDeviceId, setRuleDeviceId] = useState('');
  const [ruleWebhookType, setRuleWebhookType] = useState<AlertRule['webhook_type']>('feishu');
  const [ruleWebhookUrl, setRuleWebhookUrl] = useState('');
  const [ruleCooldown, setRuleCooldown] = useState(15);
  const [ruleEnabled, setRuleEnabled] = useState(true);
  const [savingRule, setSavingRule] = useState(false);

  const loadAlerts = useCallback(async () => {
    setAlertsLoading(true);
    try {
      const [rRes, eRes] = await Promise.all([
        fetchApi<{ rules: AlertRule[] }>('/api/alerts/rules'),
        fetchApi<{ events: AlertEvent[] }>('/api/alerts/events'),
      ]);
      setRules(rRes.rules || []);
      setEvents(eRes.events || []);
    } catch (err: any) {
      onToast?.(err?.message || '加载告警规则失败');
    } finally {
      setAlertsLoading(false);
    }
  }, [onToast]);

  const handleSaveRule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ruleName.trim() || !ruleWebhookUrl.trim()) {
      onToast?.('请填写规则名称和 Webhook URL');
      return;
    }
    setSavingRule(true);
    try {
      const payload = {
        name: ruleName.trim(),
        metric: ruleMetric,
        threshold: ruleMetric === 'offline' ? 0 : Number(ruleThreshold) || 85,
        device_id: ruleDeviceId || undefined,
        webhook_type: ruleWebhookType,
        webhook_url: ruleWebhookUrl.trim(),
        cooldown_minutes: Number(ruleCooldown) || 15,
        enabled: ruleEnabled,
      };
      if (editingRuleId) {
        await fetchApi(`/api/alerts/rules/${editingRuleId}`, {
          method: 'PATCH',
          body: JSON.stringify(payload),
        });
        onToast?.('告警规则已更新');
      } else {
        await fetchApi('/api/alerts/rules', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        onToast?.('告警规则已创建');
      }
      setShowRuleForm(false);
      setEditingRuleId(null);
      await loadAlerts();
    } catch (err: any) {
      onToast?.(err?.message || '保存告警规则失败');
    } finally {
      setSavingRule(false);
    }
  };

  const handleTestWebhook = async (url = ruleWebhookUrl, type = ruleWebhookType) => {
    if (!url.trim()) {
      onToast?.('请先输入 Webhook URL');
      return;
    }
    setTestingWebhook(true);
    try {
      await fetchApi('/api/alerts/test', {
        method: 'POST',
        body: JSON.stringify({ webhook_url: url.trim(), webhook_type: type }),
      });
      onToast?.('测试通知已发送，请检查接收端消息');
    } catch (err: any) {
      onToast?.(err?.message || '发送测试通知失败');
    } finally {
      setTestingWebhook(false);
    }
  };

  const handleCheckNow = async () => {
    setCheckingNow(true);
    try {
      const res = await fetchApi<{ ok: boolean; checked: number; triggered: number }>(
        '/api/alerts/check-now',
        { method: 'POST' }
      );
      onToast?.(`巡检完成：检查 ${res.checked ?? 0} 条规则，触发 ${res.triggered ?? 0} 条告警`);
      await loadAlerts();
    } catch (err: any) {
      onToast?.(err?.message || '执行全网巡检失败');
    } finally {
      setCheckingNow(false);
    }
  };

  const handleToggleRule = async (rule: AlertRule) => {
    try {
      await fetchApi(`/api/alerts/rules/${rule.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: !rule.enabled }),
      });
      setRules((prev) => prev.map((r) => (r.id === rule.id ? { ...r, enabled: !r.enabled } : r)));
    } catch (err: any) {
      onToast?.(err?.message || '切换规则状态失败');
    }
  };

  const handleDeleteRule = async (rule: AlertRule) => {
    if (!window.confirm(`确定删除告警规则「${rule.name}」吗？`)) return;
    try {
      await fetchApi(`/api/alerts/rules/${rule.id}`, { method: 'DELETE' });
      onToast?.('告警规则已删除');
      await loadAlerts();
    } catch (err: any) {
      onToast?.(err?.message || '删除规则失败');
    }
  };

  // ==================== 4. Temporary Guest Share Links ====================
  const [shares, setShares] = useState<ShareLinkItem[]>([]);
  const [sharesLoading, setSharesLoading] = useState(false);

  const loadShares = useCallback(async () => {
    setSharesLoading(true);
    try {
      const res = await fetchApi<{ shares: ShareLinkItem[] }>('/api/shares');
      setShares(res.shares || []);
    } catch (err: any) {
      onToast?.(err?.message || '加载访客分享列表失败');
    } finally {
      setSharesLoading(false);
    }
  }, [onToast]);

  const handleRevokeShare = async (share: ShareLinkItem) => {
    if (!window.confirm('确定立即吊销此访客链接吗？已失效后访客将无法再次连接。')) return;
    try {
      await fetchApi(`/api/shares/${share.id}`, { method: 'DELETE' });
      onToast?.('分享链接已吊销');
      await loadShares();
    } catch (err: any) {
      onToast?.(err?.message || '吊销分享链接失败');
    }
  };

  // Load data on sub-tab switch
  useEffect(() => {
    if (subTab === 'tasks') loadTasks();
    else if (subTab === 'clipboard') loadClipboard();
    else if (subTab === 'alerts') loadAlerts();
    else if (subTab === 'shares') loadShares();
  }, [subTab, loadTasks, loadClipboard, loadAlerts, loadShares]);

  useEffect(() => {
    if (subTab === 'shares' && shareRefreshSignal > 0) {
      loadShares();
    }
  }, [shareRefreshSignal, subTab, loadShares]);

  return (
    <div className="space-y-5">
      {/* Header & 4 Sub-tabs */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-white flex items-center gap-2">
            <Wrench className="w-4 h-4 text-foreground/90" />
            运维与协作中心
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">
            多机并行命令派发 · 跨设备实时剪贴板 · 巡检告警 Webhook · 临时访客链接管理
          </p>
        </div>

        <div className="inline-flex flex-wrap rounded-xl bg-slate-900 p-1 border border-slate-800 gap-0.5 self-start">
          {(
            [
              { id: 'tasks', label: '多机并行派发', icon: Terminal },
              { id: 'clipboard', label: '跨设备剪贴板', icon: Clipboard },
              { id: 'alerts', label: '巡检与告警', icon: Bell },
              { id: 'shares', label: '临时访客分享', icon: Share2 },
            ] as const
          ).map((t) => {
            const Icon = t.icon;
            return (
              <button
                key={t.id}
                onClick={() => setSubTab(t.id)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition ${
                  subTab === t.id ? 'bg-primary text-primary-foreground' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                {t.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* ==================== TAB 1: PARALLEL TASKS ==================== */}
      {subTab === 'tasks' && (
        <div className="space-y-5">
          <form
            onSubmit={handleRunTask}
            className="rounded-2xl border border-slate-800 bg-card p-4 sm:p-5 space-y-4 text-xs"
          >
            {/* Device selector */}
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-slate-200">
                  目标在线设备（已选 <strong className="text-foreground/90">{taskDeviceIds.size}</strong> / {onlineDevices.length}）
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setTaskDeviceIds(new Set(onlineDevices.map((d) => d.id)))}
                    className="px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-foreground/90 text-[11px]"
                  >
                    全选在线
                  </button>
                  <button
                    type="button"
                    onClick={() => setTaskDeviceIds(new Set())}
                    className="px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 text-[11px]"
                  >
                    清空
                  </button>
                  {groups.map((g) => (
                    <button
                      key={g}
                      type="button"
                      onClick={() => {
                        const groupIds = onlineDevices
                          .filter((d) => (d.group_name || '默认分组') === g)
                          .map((d) => d.id);
                        setTaskDeviceIds(new Set(groupIds));
                      }}
                      className="px-2 py-0.5 rounded bg-slate-800/80 hover:bg-slate-700 text-slate-300 text-[11px]"
                    >
                      仅「{g}」
                    </button>
                  ))}
                </div>
              </div>

              {onlineDevices.length === 0 ? (
                <div className="rounded-xl border border-dashed border-slate-800 p-4 text-center text-slate-500">
                  暂无在线设备可执行命令
                </div>
              ) : (
                <div className="flex flex-wrap gap-2">
                  {onlineDevices.map((d) => {
                    const checked = taskDeviceIds.has(d.id);
                    return (
                      <button
                        key={d.id}
                        type="button"
                        onClick={() => {
                          setTaskDeviceIds((prev) => {
                            const next = new Set(prev);
                            if (next.has(d.id)) next.delete(d.id);
                            else next.add(d.id);
                            return next;
                          });
                        }}
                        className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs transition ${
                          checked
                            ? 'border-foreground/50 bg-secondary text-foreground/90'
                            : 'border-slate-700/80 bg-slate-900/70 text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                        <span>{d.name}</span>
                        <span className="text-[10px] font-mono opacity-60">{d.os}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Preset command chips */}
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] text-slate-400 mr-1">快捷预设：</span>
              {PRESET_COMMANDS.map((p) => (
                <button
                  key={p.label}
                  type="button"
                  onClick={() => {
                    setTaskName(p.label);
                    setTaskCmd(p.cmd);
                  }}
                  className="px-2.5 py-1 rounded-full border border-slate-700 bg-slate-800/80 hover:border-border hover:text-foreground/90 text-slate-300 text-[11px] transition"
                >
                  {p.label}
                </button>
              ))}
            </div>

            {/* Command input & options */}
            <div className="grid grid-cols-1 md:grid-cols-4 gap-2.5">
              <input
                value={taskName}
                onChange={(e) => setTaskName(e.target.value)}
                placeholder="任务名称（可选）"
                className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100 placeholder-slate-500 focus:border-foreground/40 focus:outline-none"
              />
              <select
                value={taskShell}
                onChange={(e) => setTaskShell(e.target.value)}
                className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100 focus:border-foreground/40 focus:outline-none"
              >
                <option value="">默认 Shell (自动)</option>
                <option value="bash">bash</option>
                <option value="sh">sh</option>
                <option value="powershell">PowerShell</option>
                <option value="cmd">CMD</option>
              </select>
              <input
                value={taskCwd}
                onChange={(e) => setTaskCwd(e.target.value)}
                placeholder="工作目录 cwd（可选）"
                className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-slate-100 placeholder-slate-500 focus:border-foreground/40 focus:outline-none"
              />
              <div className="flex items-center gap-2 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2">
                <span className="text-slate-400 shrink-0">超时(s)</span>
                <input
                  type="number"
                  min={5}
                  max={600}
                  value={taskTimeout}
                  onChange={(e) => setTaskTimeout(Number(e.target.value) || 30)}
                  className="w-full bg-transparent text-slate-100 font-mono focus:outline-none"
                />
              </div>
            </div>

            <div className="flex flex-col sm:flex-row gap-2.5">
              <textarea
                rows={2}
                value={taskCmd}
                onChange={(e) => setTaskCmd(e.target.value)}
                placeholder="输入要在选中设备上同时执行的 Shell 命令..."
                className="flex-1 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-emerald-300 placeholder-slate-500 focus:border-foreground/40 focus:outline-none"
              />
              <button
                type="submit"
                disabled={runningTask || taskDeviceIds.size === 0}
                className="inline-flex items-center justify-center gap-1.5 px-5 py-2.5 rounded-xl bg-primary hover:bg-primary disabled:opacity-40 text-primary-foreground font-semibold shadow-lg shadow-sm transition shrink-0"
              >
                {runningTask ? (
                  <RefreshCw className="w-4 h-4 animate-spin" />
                ) : (
                  <Play className="w-4 h-4" />
                )}
                并行执行
              </button>
            </div>
          </form>

          {/* Task Results + History */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
            {/* Past tasks sidebar */}
            <div className="lg:col-span-4 rounded-2xl border border-slate-800 bg-card overflow-hidden flex flex-col max-h-[540px]">
              <div className="px-4 py-3 border-b border-slate-800 flex items-center justify-between text-xs font-medium text-slate-200">
                <span>派发历史 ({tasks.length})</span>
                <button
                  onClick={loadTasks}
                  disabled={loadingTasks}
                  className="p-1 rounded hover:bg-slate-800 text-slate-400"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loadingTasks ? 'animate-spin' : ''}`} />
                </button>
              </div>
              <div className="divide-y divide-slate-800/70 overflow-y-auto flex-1">
                {tasks.length === 0 ? (
                  <div className="p-8 text-center text-xs text-slate-500">暂无派发记录</div>
                ) : (
                  tasks.map((t) => {
                    const isActive = activeTask?.id === t.id;
                    const okCount = (t.results || []).filter(
                      (r) => r.ok || r.exit_code === 0
                    ).length;
                    const total = (t.results || []).length || t.device_ids?.length || 0;
                    return (
                      <div
                        key={t.id}
                        onClick={() => setActiveTaskId(t.id)}
                        className={`p-3 cursor-pointer transition flex items-start justify-between gap-2 ${
                          isActive ? 'bg-secondary border-l-2 border-foreground/50' : 'hover:bg-slate-800/40'
                        }`}
                      >
                        <div className="min-w-0 space-y-1">
                          <div className="text-xs font-medium text-slate-100 truncate">
                            {t.name || t.cmd}
                          </div>
                          <div className="text-[11px] font-mono text-slate-400 truncate">
                            {t.cmd}
                          </div>
                          <div className="flex items-center gap-2 text-[10px] text-slate-500">
                            <span>{new Date(t.created_at).toLocaleString()}</span>
                            <span className="text-emerald-400">
                              {okCount}/{total} 成功
                            </span>
                          </div>
                        </div>
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            handleDeleteTask(t.id);
                          }}
                          className="p-1 rounded text-slate-500 hover:text-rose-400 hover:bg-rose-500/10 shrink-0"
                          title="删除记录"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    );
                  })
                )}
              </div>
            </div>

            {/* Active task output cards */}
            <div className="lg:col-span-8 space-y-3">
              {!activeTask ? (
                <div className="rounded-2xl border border-dashed border-slate-800 bg-slate-900/30 p-12 text-center text-xs text-slate-500">
                  在上方选择设备并执行命令，各设备并行输出结果将在此聚合展示
                </div>
              ) : (
                <>
                  <div className="rounded-xl border border-slate-800 bg-slate-900/70 px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="font-mono text-foreground/90 truncate">$ {activeTask.cmd}</div>
                    <div className="text-[11px] text-slate-400">
                      {new Date(activeTask.created_at).toLocaleString()}
                    </div>
                  </div>
                  <div className="grid grid-cols-1 xl:grid-cols-2 gap-3">
                    {(activeTask.results || []).map((r, idx) => {
                      const devName =
                        r.device_name || deviceMap.get(r.device_id)?.name || r.device_id;
                      const isOk = r.ok ?? r.exit_code === 0;
                      const combinedOutput = [r.stdout, r.stderr, r.error].filter(Boolean).join('\n');
                      const copyKey = `task_${activeTask.id}_${idx}`;
                      return (
                        <div
                          key={`${r.device_id}_${idx}`}
                          className="rounded-2xl border border-slate-800 bg-card overflow-hidden flex flex-col"
                        >
                          <div className="px-3.5 py-2 border-b border-slate-800 flex items-center justify-between gap-2 text-xs bg-slate-900/70">
                            <div className="flex items-center gap-2 min-w-0">
                              <span className="font-semibold text-white truncate">{devName}</span>
                              <span
                                className={`px-1.5 py-0.5 rounded font-mono text-[10px] border ${
                                  isOk
                                    ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                                    : 'border-rose-500/40 bg-rose-500/15 text-rose-300'
                                }`}
                              >
                                exit {r.exit_code ?? (isOk ? 0 : -1)}
                              </span>
                            </div>
                            <div className="flex items-center gap-2 shrink-0 text-[11px] text-slate-400">
                              {r.duration_ms !== undefined && (
                                <span className="font-mono">{r.duration_ms}ms</span>
                              )}
                              <button
                                onClick={() => copyText(copyKey, combinedOutput || '(无输出)')}
                                className="p-1 rounded hover:bg-slate-800 text-slate-300"
                                title="复制输出"
                              >
                                {copiedId === copyKey ? (
                                  <Check className="w-3.5 h-3.5 text-emerald-400" />
                                ) : (
                                  <Copy className="w-3.5 h-3.5" />
                                )}
                              </button>
                            </div>
                          </div>
                          <div className="p-3 font-mono text-[11px] max-h-60 overflow-auto space-y-2 bg-background">
                            {r.stdout && (
                              <pre className="text-slate-200 whitespace-pre-wrap break-all">
                                {r.stdout}
                              </pre>
                            )}
                            {r.stderr && (
                              <pre className="text-amber-300 whitespace-pre-wrap break-all">
                                {r.stderr}
                              </pre>
                            )}
                            {r.error && (
                              <pre className="text-rose-400 whitespace-pre-wrap break-all">
                                {r.error}
                              </pre>
                            )}
                            {!r.stdout && !r.stderr && !r.error && (
                              <div className="text-slate-600 italic">(无标准输出)</div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ==================== TAB 2: CROSS-DEVICE CLIPBOARD ==================== */}
      {subTab === 'clipboard' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <div className="lg:col-span-5 space-y-4">
            {/* Global Sync Settings */}
            <div className="rounded-2xl border border-slate-800 bg-card p-4 sm:p-5 space-y-4 text-xs">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="text-sm font-semibold text-white">全局剪贴板同步</h3>
                  <p className="text-[11px] text-slate-400 mt-0.5">
                    开启后，参与设备间复制的文本会自动加密分发同步
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    const next = !clipEnabled;
                    setClipEnabled(next);
                    saveClipboardSettings(next, clipDeviceIds);
                  }}
                  className={`px-3 py-1.5 rounded-full font-semibold border transition ${
                    clipEnabled
                      ? 'border-emerald-500/50 bg-emerald-500/20 text-emerald-300'
                      : 'border-slate-700 bg-slate-800 text-slate-400'
                  }`}
                >
                  {clipEnabled ? '已开启同步' : '已关闭'}
                </button>
              </div>

              <div className="space-y-2">
                <div className="text-slate-300 font-medium">参与同步的设备</div>
                <div className="space-y-1.5 max-h-56 overflow-y-auto pr-1">
                  {devices.map((d) => {
                    const checked = clipDeviceIds.has(d.id);
                    return (
                      <label
                        key={d.id}
                        className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-900/60 px-3 py-2 cursor-pointer hover:border-slate-700"
                      >
                        <span className="inline-flex items-center gap-2">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => {
                              setClipDeviceIds((prev) => {
                                const next = new Set(prev);
                                if (next.has(d.id)) next.delete(d.id);
                                else next.add(d.id);
                                return next;
                              });
                            }}
                          />
                          <span
                            className={`w-1.5 h-1.5 rounded-full ${
                              d.online ? 'bg-emerald-400' : 'bg-slate-600'
                            }`}
                          />
                          <span className="text-slate-200">{d.name}</span>
                        </span>
                        <span className="text-[10px] font-mono text-slate-500">{d.os}</span>
                      </label>
                    );
                  })}
                </div>
              </div>

              <button
                type="button"
                disabled={clipSaving}
                onClick={() => saveClipboardSettings()}
                className="w-full inline-flex items-center justify-center gap-1.5 py-2 rounded-xl bg-primary hover:bg-primary disabled:opacity-50 text-primary-foreground font-semibold transition"
              >
                <Save className="w-3.5 h-3.5" />
                保存参与设备设置
              </button>
            </div>

            {/* Manual Push */}
            <div className="rounded-2xl border border-slate-800 bg-card p-4 sm:p-5 space-y-3 text-xs">
              <div className="font-semibold text-white">手动推送文本到选中设备</div>
              <textarea
                rows={4}
                value={pushText}
                onChange={(e) => setPushText(e.target.value)}
                placeholder="粘贴验证码、代码片段或链接，一键写入所有已勾选设备的系统剪贴板..."
                className="w-full rounded-xl border border-slate-700 bg-slate-950 p-3 text-xs text-slate-100 placeholder-slate-500 focus:border-foreground/40 focus:outline-none"
              />
              <button
                type="button"
                disabled={pushingClip || !pushText.trim()}
                onClick={() => handlePushClipboard()}
                className="w-full inline-flex items-center justify-center gap-1.5 py-2 rounded-xl bg-primary hover:bg-primary disabled:opacity-40 text-primary-foreground font-semibold transition"
              >
                {pushingClip ? (
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Send className="w-3.5 h-3.5" />
                )}
                立即推送到 {clipDeviceIds.size > 0 ? `${clipDeviceIds.size} 台选中设备` : '在线设备'}
              </button>
            </div>
          </div>

          {/* Clipboard History */}
          <div className="lg:col-span-7 rounded-2xl border border-slate-800 bg-card overflow-hidden flex flex-col">
            <div className="px-4 py-3 border-b border-slate-800 flex items-center justify-between text-xs font-medium text-slate-200">
              <span>剪贴板同步历史 ({clipHistory.length})</span>
              <button
                onClick={loadClipboard}
                disabled={clipLoading}
                className="p-1.5 rounded-lg hover:bg-slate-800 text-slate-400"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${clipLoading ? 'animate-spin' : ''}`} />
              </button>
            </div>
            <div className="divide-y divide-slate-800/70 max-h-[540px] overflow-y-auto">
              {clipHistory.length === 0 ? (
                <div className="p-10 text-center text-xs text-slate-500">
                  暂无剪贴板同步记录
                </div>
              ) : (
                clipHistory.map((item) => {
                  const srcName =
                    item.source_device_name ||
                    (item.source_device_id ? deviceMap.get(item.source_device_id)?.name : '') ||
                    'Web 控制台';
                  return (
                    <div key={item.id} className="p-4 space-y-2 hover:bg-slate-800/25">
                      <div className="flex items-center justify-between gap-2 text-[11px]">
                        <div className="flex items-center gap-2 text-slate-400">
                          <span className="px-2 py-0.5 rounded bg-secondary text-foreground/90 border border-border">
                            {srcName}
                          </span>
                          <span>{new Date(item.created_at).toLocaleString()}</span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <button
                            onClick={() => copyText(`clip_${item.id}`, item.text)}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 transition"
                          >
                            {copiedId === `clip_${item.id}` ? (
                              <Check className="w-3 h-3 text-emerald-400" />
                            ) : (
                              <Copy className="w-3 h-3" />
                            )}
                            复制
                          </button>
                          <button
                            onClick={() => handlePushClipboard(item.text)}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-secondary hover:bg-accent border border-border text-foreground/90 transition"
                          >
                            <Send className="w-3 h-3" />
                            重推
                          </button>
                        </div>
                      </div>
                      <pre className="rounded-xl bg-slate-950/90 border border-slate-800/90 p-2.5 text-xs font-mono text-slate-200 whitespace-pre-wrap break-all max-h-36 overflow-auto">
                        {item.text}
                      </pre>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}

      {/* ==================== TAB 3: ALERTS & HEALTH CHECKS ==================== */}
      {subTab === 'alerts' && (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-sm font-medium text-slate-200">
              告警规则 ({rules.length})
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                onClick={handleCheckNow}
                disabled={checkingNow}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-emerald-500/40 bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 text-xs font-medium transition"
              >
                <Activity className={`w-3.5 h-3.5 ${checkingNow ? 'animate-pulse' : ''}`} />
                {checkingNow ? '巡检中...' : '立即全网巡检'}
              </button>
              <button
                onClick={loadAlerts}
                disabled={alertsLoading}
                className="p-2 rounded-xl border border-slate-700 bg-slate-800 hover:bg-slate-700 text-slate-200"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${alertsLoading ? 'animate-spin' : ''}`} />
              </button>
              <button
                onClick={() => {
                  setEditingRuleId(null);
                  setRuleName('');
                  setRuleMetric('offline');
                  setRuleThreshold(85);
                  setRuleDeviceId('');
                  setRuleWebhookType('feishu');
                  setRuleWebhookUrl('');
                  setRuleCooldown(15);
                  setRuleEnabled(true);
                  setShowRuleForm((v) => !v);
                }}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-primary hover:bg-primary/90 text-primary-foreground text-xs font-semibold transition"
              >
                <Plus className="w-3.5 h-3.5" />
                新建告警规则
              </button>
            </div>
          </div>

          {showRuleForm && (
            <form
              onSubmit={handleSaveRule}
              className="rounded-2xl border border-border bg-card p-4 sm:p-5 space-y-3.5 text-xs"
            >
              <div className="flex items-center justify-between">
                <span className="font-semibold text-white">
                  {editingRuleId ? '编辑告警规则' : '创建巡检告警规则'}
                </span>
                <button type="button" onClick={() => setShowRuleForm(false)}>
                  <X className="w-4 h-4 text-slate-400" />
                </button>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
                <div>
                  <label className="block text-slate-400 mb-1">规则名称</label>
                  <input
                    value={ruleName}
                    onChange={(e) => setRuleName(e.target.value)}
                    placeholder="如：生产节点离线告警"
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-slate-400 mb-1">监控指标</label>
                  <select
                    value={ruleMetric}
                    onChange={(e) => setRuleMetric(e.target.value as AlertRule['metric'])}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
                  >
                    <option value="offline">离线告警</option>
                    <option value="cpu">CPU ≥ %</option>
                    <option value="mem">内存 ≥ %</option>
                    <option value="disk">磁盘 ≥ %</option>
                  </select>
                </div>
                <div>
                  <label className="block text-slate-400 mb-1">阈值 (%)</label>
                  <input
                    type="number"
                    min={1}
                    max={100}
                    disabled={ruleMetric === 'offline'}
                    value={ruleMetric === 'offline' ? 0 : ruleThreshold}
                    onChange={(e) => setRuleThreshold(Number(e.target.value) || 85)}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-slate-100 disabled:opacity-40"
                  />
                </div>
                <div>
                  <label className="block text-slate-400 mb-1">适用设备</label>
                  <select
                    value={ruleDeviceId}
                    onChange={(e) => setRuleDeviceId(e.target.value)}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
                  >
                    <option value="">全部受管设备</option>
                    {devices.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
                <div className="md:col-span-3">
                  <label className="block text-slate-400 mb-1">Webhook 渠道</label>
                  <select
                    value={ruleWebhookType}
                    onChange={(e) => setRuleWebhookType(e.target.value as AlertRule['webhook_type'])}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
                  >
                    {(Object.keys(WEBHOOK_LABELS) as AlertRule['webhook_type'][]).map((k) => (
                      <option key={k} value={k}>
                        {WEBHOOK_LABELS[k]}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="md:col-span-6">
                  <label className="block text-slate-400 mb-1">Webhook URL</label>
                  <input
                    value={ruleWebhookUrl}
                    onChange={(e) => setRuleWebhookUrl(e.target.value)}
                    placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/..."
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-slate-100"
                  />
                </div>
                <div className="md:col-span-3 flex items-center gap-2">
                  <div className="flex-1">
                    <label className="block text-slate-400 mb-1">静默冷却(分)</label>
                    <input
                      type="number"
                      min={1}
                      max={1440}
                      value={ruleCooldown}
                      onChange={(e) => setRuleCooldown(Number(e.target.value) || 15)}
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-slate-100"
                    />
                  </div>
                  <button
                    type="button"
                    disabled={testingWebhook || !ruleWebhookUrl.trim()}
                    onClick={() => handleTestWebhook()}
                    className="px-3 py-2 rounded-lg border border-border bg-secondary hover:bg-accent disabled:opacity-40 text-foreground/90 font-medium shrink-0"
                  >
                    {testingWebhook ? '发送中...' : '发送测试通知'}
                  </button>
                </div>
              </div>

              <div className="flex items-center justify-between pt-1">
                <label className="inline-flex items-center gap-1.5 text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={ruleEnabled}
                    onChange={(e) => setRuleEnabled(e.target.checked)}
                  />
                  启用规则
                </label>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setShowRuleForm(false)}
                    className="px-3.5 py-1.5 rounded-lg bg-slate-800 text-slate-300"
                  >
                    取消
                  </button>
                  <button
                    type="submit"
                    disabled={savingRule}
                    className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-primary hover:bg-primary/90 text-primary-foreground font-semibold"
                  >
                    <Save className="w-3.5 h-3.5" />
                    保存规则
                  </button>
                </div>
              </div>
            </form>
          )}

          {/* Rules List */}
          {rules.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-slate-800 bg-slate-900/40 p-8 text-center text-xs text-slate-500">
              尚未配置巡检告警规则，点击右上角「新建告警规则」接入飞书 / 企微 / 钉钉 / Telegram 通知。
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
              {rules.map((r) => (
                <div
                  key={r.id}
                  className={`rounded-2xl border p-4 space-y-2.5 text-xs ${
                    r.enabled
                      ? 'border-slate-700/80 bg-secondary/90'
                      : 'border-slate-800 bg-card/70 opacity-70'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="space-y-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-semibold text-sm text-white">{r.name}</span>
                        <span className="px-2 py-0.5 rounded-full text-[10px] border border-amber-500/35 bg-amber-500/15 text-amber-300">
                          {METRIC_LABELS[r.metric] || r.metric}
                          {r.metric !== 'offline' ? ` ${r.threshold}%` : ''}
                        </span>
                        <span className="px-2 py-0.5 rounded-full text-[10px] border border-border bg-secondary text-foreground/90">
                          {WEBHOOK_LABELS[r.webhook_type] || r.webhook_type}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-400">
                        范围：{r.device_id ? deviceMap.get(r.device_id)?.name || r.device_name || r.device_id : '全部设备'} · 冷却 {r.cooldown_minutes} 分钟
                      </div>
                    </div>
                    <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-300 cursor-pointer shrink-0">
                      <input
                        type="checkbox"
                        checked={r.enabled}
                        onChange={() => handleToggleRule(r)}
                      />
                      {r.enabled ? '启用' : '暂停'}
                    </label>
                  </div>

                  <div className="flex items-center justify-between pt-2 border-t border-slate-800/80">
                    <span className="text-[10px] font-mono text-slate-500 truncate max-w-[200px]">
                      {r.webhook_url}
                    </span>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        onClick={() => handleTestWebhook(r.webhook_url, r.webhook_type)}
                        className="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-foreground/90 text-[11px]"
                      >
                        测试
                      </button>
                      <button
                        onClick={() => {
                          setEditingRuleId(r.id);
                          setRuleName(r.name);
                          setRuleMetric(r.metric);
                          setRuleThreshold(r.threshold || 85);
                          setRuleDeviceId(r.device_id || '');
                          setRuleWebhookType(r.webhook_type);
                          setRuleWebhookUrl(r.webhook_url);
                          setRuleCooldown(r.cooldown_minutes || 15);
                          setRuleEnabled(Boolean(r.enabled));
                          setShowRuleForm(true);
                        }}
                        className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800"
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                      </button>
                      <button
                        onClick={() => handleDeleteRule(r)}
                        className="p-1.5 rounded-lg text-slate-400 hover:text-rose-400 hover:bg-rose-500/10"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Alert Events Log */}
          <div className="rounded-2xl border border-slate-800 bg-card overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-800 text-xs font-medium text-slate-200 flex items-center gap-1.5">
              <ShieldAlert className="w-3.5 h-3.5 text-amber-400" />
              告警事件日志 ({events.length})
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-900/70 text-slate-400 border-b border-slate-800">
                  <tr>
                    <th className="px-4 py-2.5">时间</th>
                    <th className="px-4 py-2.5">设备 / 规则</th>
                    <th className="px-4 py-2.5">告警详情</th>
                    <th className="px-4 py-2.5">推送状态</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {events.length === 0 ? (
                    <tr>
                      <td colSpan={4} className="px-4 py-8 text-center text-slate-500">
                        暂无告警事件记录
                      </td>
                    </tr>
                  ) : (
                    events.map((ev) => (
                      <tr key={ev.id} className="hover:bg-slate-800/30">
                        <td className="px-4 py-2.5 font-mono text-slate-400 whitespace-nowrap">
                          {new Date(ev.created_at).toLocaleString()}
                        </td>
                        <td className="px-4 py-2.5">
                          <div className="text-slate-200 font-medium">
                            {ev.device_name || (ev.device_id ? deviceMap.get(ev.device_id)?.name : '') || '-'}
                          </div>
                          <div className="text-[11px] text-slate-500">{ev.rule_name || ev.metric || ''}</div>
                        </td>
                        <td className="px-4 py-2.5 text-slate-300">{ev.message}</td>
                        <td className="px-4 py-2.5 whitespace-nowrap">
                          {ev.webhook_ok === false ? (
                            <span
                              title={ev.webhook_error}
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-rose-500/15 text-rose-300 border border-rose-500/35 text-[11px]"
                            >
                              <XCircle className="w-3 h-3" />
                              推送失败
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/35 text-[11px]">
                              <CheckCircle2 className="w-3 h-3" />
                              已送达
                            </span>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ==================== TAB 4: TEMPORARY GUEST SHARES ==================== */}
      {subTab === 'shares' && (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <div className="text-sm font-medium text-slate-200">
              临时访客分享链接 ({shares.length})
            </div>
            <div className="flex items-center gap-2">
              <button
                onClick={loadShares}
                disabled={sharesLoading}
                className="p-2 rounded-xl border border-slate-700 bg-slate-800 hover:bg-slate-700 text-slate-200"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${sharesLoading ? 'animate-spin' : ''}`} />
              </button>
              <button
                onClick={() => onOpenShareModal(null)}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-primary hover:bg-primary/90 text-primary-foreground text-xs font-semibold transition"
              >
                <Plus className="w-3.5 h-3.5" />
                新建分享链接
              </button>
            </div>
          </div>

          <div className="rounded-2xl border border-slate-800 bg-card overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-900/70 text-slate-400 border-b border-slate-800">
                  <tr>
                    <th className="px-4 py-2.5">目标设备 / 标签</th>
                    <th className="px-4 py-2.5">权限</th>
                    <th className="px-4 py-2.5">使用次数</th>
                    <th className="px-4 py-2.5">有效期</th>
                    <th className="px-4 py-2.5 text-right">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {shares.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-4 py-10 text-center text-slate-500">
                        暂无临时分享链接，点击「新建分享链接」生成免登录访客入口
                      </td>
                    </tr>
                  ) : (
                    shares.map((s) => {
                      const expired = s.revoked || s.expires_at <= Date.now();
                      const uses = s.uses_count ?? s.use_count ?? 0;
                      const url = s.share_url?.startsWith('http')
                        ? s.share_url
                        : s.share_url
                        ? `${window.location.origin}${s.share_url}`
                        : s.token
                        ? `${window.location.origin}/share/${s.token}`
                        : '';
                      return (
                        <tr key={s.id} className={expired ? 'opacity-55' : 'hover:bg-slate-800/30'}>
                          <td className="px-4 py-3">
                            <div className="font-medium text-slate-100">
                              {s.device_name || deviceMap.get(s.device_id)?.name || s.device_id}
                            </div>
                            {s.label && (
                              <div className="text-[11px] text-slate-400 mt-0.5">{s.label}</div>
                            )}
                          </td>
                          <td className="px-4 py-3 whitespace-nowrap">
                            {s.permission === 'control' ? (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-amber-500/40 bg-amber-500/15 text-amber-300 text-[11px]">
                                <MousePointer2 className="w-3 h-3" />
                                可控制
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-border bg-secondary text-foreground/90 text-[11px]">
                                <Eye className="w-3 h-3" />
                                仅观看
                              </span>
                            )}
                          </td>
                          <td className="px-4 py-3 font-mono text-slate-300 whitespace-nowrap">
                            {uses} / {s.max_uses ? s.max_uses : '∞'}
                          </td>
                          <td className="px-4 py-3 whitespace-nowrap">
                            <div className="inline-flex items-center gap-1 text-slate-300">
                              <Clock className="w-3 h-3 text-slate-400" />
                              {s.revoked ? '已吊销' : formatRemaining(s.expires_at)}
                            </div>
                            <div className="text-[10px] text-slate-500 font-mono">
                              {new Date(s.expires_at).toLocaleString()}
                            </div>
                          </td>
                          <td className="px-4 py-3 text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-1.5">
                              {url && !expired && (
                                <button
                                  onClick={() => copyText(`share_${s.id}`, url, '分享链接已复制')}
                                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-foreground/90 transition"
                                >
                                  {copiedId === `share_${s.id}` ? (
                                    <Check className="w-3 h-3 text-emerald-400" />
                                  ) : (
                                    <Copy className="w-3 h-3" />
                                  )}
                                  复制链接
                                </button>
                              )}
                              <button
                                onClick={() => handleRevokeShare(s)}
                                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/35 text-rose-300 transition"
                              >
                                <Trash2 className="w-3 h-3" />
                                {expired ? '删除' : '立即吊销'}
                              </button>
                            </div>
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
      )}
    </div>
  );
};
