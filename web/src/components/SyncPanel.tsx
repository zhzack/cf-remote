import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  FolderSync,
  ArrowLeftRight,
  ArrowRight,
  Play,
  RefreshCw,
  Trash2,
  Plus,
  Clock,
  CheckCircle2,
  AlertTriangle,
  File as FileIcon,
  Folder,
  Search,
  Edit3,
  Zap,
  Wifi,
  History,
  Save,
  X,
} from 'lucide-react';
import { fetchApi } from '../api';
import { DeviceItem, SyncDiffItem, SyncDiffResult, SyncJob, SyncRun } from '../types';

interface Props {
  devices: DeviceItem[];
  onToast?: (msg: string) => void;
}

const DEFAULT_EXCLUDES = '.git, node_modules, .DS_Store, __pycache__, Thumbs.db, .cf_trash';

const SCHEDULE_LABELS: Record<SyncJob['schedule'], string> = {
  manual: '仅手动',
  '15m': '每 15 分钟',
  '30m': '每 30 分钟',
  '1h': '每小时',
  '6h': '每 6 小时',
  '12h': '每 12 小时',
  daily: '每天',
};

const STATUS_META: Record<
  SyncDiffItem['status'],
  { label: string; badgeCls: string; pillActiveCls: string }
> = {
  only_src: {
    label: '仅源端新增',
    badgeCls: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35',
    pillActiveCls: 'bg-emerald-600 text-white border-emerald-500',
  },
  only_dst: {
    label: '仅目标存在',
    badgeCls: 'bg-secondary text-foreground/90 border-border',
    pillActiveCls: 'bg-primary text-primary-foreground border-foreground/50',
  },
  src_newer: {
    label: '源端较新',
    badgeCls: 'bg-secondary text-foreground/90 border-border',
    pillActiveCls: 'bg-primary text-primary-foreground border-foreground/50',
  },
  dst_newer: {
    label: '目标较新',
    badgeCls: 'bg-amber-500/15 text-amber-300 border-amber-500/35',
    pillActiveCls: 'bg-amber-600 text-white border-amber-500',
  },
  conflict: {
    label: '冲突',
    badgeCls: 'bg-rose-500/15 text-rose-300 border-rose-500/35',
    pillActiveCls: 'bg-rose-600 text-white border-rose-500',
  },
};

function formatBytes(bytes?: number): string {
  if (bytes === undefined || bytes === null || !Number.isFinite(bytes)) return '-';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatMtime(ts?: number): string {
  if (!ts) return '-';
  const ms = ts > 1e12 ? ts : ts * 1000;
  return new Date(ms).toLocaleString();
}

function parseExcludes(raw: string): string[] {
  return raw
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export const SyncPanel: React.FC<Props> = ({ devices, onToast }) => {
  const [subTab, setSubTab] = useState<'diff' | 'jobs'>('diff');

  // --- Instant Diff & Sync state ---
  const [srcDeviceId, setSrcDeviceId] = useState<string>('');
  const [srcPath, setSrcPath] = useState<string>('~/Desktop');
  const [dstDeviceId, setDstDeviceId] = useState<string>('');
  const [dstPath, setDstPath] = useState<string>('~/Desktop');
  const [excludesRaw, setExcludesRaw] = useState<string>(DEFAULT_EXCLUDES);
  const [useSha256, setUseSha256] = useState<boolean>(false);
  const [backupTrash, setBackupTrash] = useState<boolean>(true);
  const [deleteExtra, setDeleteExtra] = useState<boolean>(false);

  const [diffLoading, setDiffLoading] = useState<boolean>(false);
  const [diffResult, setDiffResult] = useState<SyncDiffResult | null>(null);
  const [statusFilter, setStatusFilter] = useState<'all' | SyncDiffItem['status']>('all');
  const [pathKeyword, setPathKeyword] = useState<string>('');
  const [selectedRels, setSelectedRels] = useState<Set<string>>(new Set());
  const [syncRunning, setSyncRunning] = useState<boolean>(false);
  const [lastRun, setLastRun] = useState<SyncRun | null>(null);

  // --- Recurring Jobs & History state ---
  const [jobs, setJobs] = useState<SyncJob[]>([]);
  const [runs, setRuns] = useState<SyncRun[]>([]);
  const [loadingJobs, setLoadingJobs] = useState<boolean>(false);
  const [runningJobId, setRunningJobId] = useState<string | null>(null);

  const [showJobForm, setShowJobForm] = useState<boolean>(false);
  const [editingJobId, setEditingJobId] = useState<string | null>(null);
  const [jobName, setJobName] = useState<string>('');
  const [jobSrcDev, setJobSrcDev] = useState<string>('');
  const [jobSrcPath, setJobSrcPath] = useState<string>('~/Desktop');
  const [jobDstDev, setJobDstDev] = useState<string>('');
  const [jobDstPath, setJobDstPath] = useState<string>('~/Desktop');
  const [jobMode, setJobMode] = useState<'one_way' | 'two_way'>('one_way');
  const [jobSchedule, setJobSchedule] = useState<SyncJob['schedule']>('1h');
  const [jobExcludes, setJobExcludes] = useState<string>(DEFAULT_EXCLUDES);
  const [jobBackupTrash, setJobBackupTrash] = useState<boolean>(true);
  const [jobDeleteExtra, setJobDeleteExtra] = useState<boolean>(false);
  const [jobEnabled, setJobEnabled] = useState<boolean>(true);
  const [savingJob, setSavingJob] = useState<boolean>(false);

  const deviceMap = useMemo(() => {
    const map = new Map<string, DeviceItem>();
    for (const d of devices) map.set(d.id, d);
    return map;
  }, [devices]);

  const onlineDevices = useMemo(() => devices.filter((d) => d.online), [devices]);

  // Auto-preselect first two devices
  useEffect(() => {
    if (!srcDeviceId && devices.length > 0) {
      const first = onlineDevices[0] || devices[0];
      if (first) setSrcDeviceId(first.id);
    }
    if (!dstDeviceId && devices.length > 1) {
      const second = onlineDevices[1] || devices.find((d) => d.id !== (srcDeviceId || devices[0]?.id));
      if (second) setDstDeviceId(second.id);
    }
  }, [devices, onlineDevices, srcDeviceId, dstDeviceId]);

  const loadJobsAndRuns = useCallback(async () => {
    setLoadingJobs(true);
    try {
      const [jobsRes, runsRes] = await Promise.all([
        fetchApi<{ jobs: SyncJob[] }>('/api/sync/jobs'),
        fetchApi<{ runs: SyncRun[] }>('/api/sync/runs'),
      ]);
      setJobs(jobsRes.jobs || []);
      setRuns(runsRes.runs || []);
    } catch (err: any) {
      onToast?.(err?.message || '加载同步任务失败');
    } finally {
      setLoadingJobs(false);
    }
  }, [onToast]);

  useEffect(() => {
    if (subTab === 'jobs') {
      loadJobsAndRuns();
    }
  }, [subTab, loadJobsAndRuns]);

  const handleSwapEndpoints = () => {
    setSrcDeviceId(dstDeviceId);
    setDstDeviceId(srcDeviceId);
    setSrcPath(dstPath);
    setDstPath(srcPath);
    setDiffResult(null);
    setSelectedRels(new Set());
  };

  const handleRunDiff = async () => {
    if (!srcDeviceId || !dstDeviceId) {
      onToast?.('请选择源设备和目标设备');
      return;
    }
    if (!srcPath.trim() || !dstPath.trim()) {
      onToast?.('请填写源目录与目标目录路径');
      return;
    }
    setDiffLoading(true);
    setLastRun(null);
    try {
      const res = await fetchApi<SyncDiffResult>('/api/sync/diff', {
        method: 'POST',
        body: JSON.stringify({
          src_device_id: srcDeviceId,
          src_path: srcPath.trim(),
          dst_device_id: dstDeviceId,
          dst_path: dstPath.trim(),
          excludes: parseExcludes(excludesRaw),
          hash: useSha256,
          use_sha256: useSha256,
        }),
      });
      setDiffResult(res);
      setStatusFilter('all');
      const autoSelected = new Set<string>(
        (res.items || []).filter((it) => !it.is_dir).map((it) => it.rel)
      );
      setSelectedRels(autoSelected);
      onToast?.(`对比完成：共发现 ${(res.items || []).length} 项差异`);
    } catch (err: any) {
      onToast?.(err?.message || '目录对比失败');
    } finally {
      setDiffLoading(false);
    }
  };

  const filteredItems = useMemo(() => {
    if (!diffResult?.items) return [];
    return diffResult.items.filter((it) => {
      if (statusFilter !== 'all' && it.status !== statusFilter) return false;
      if (pathKeyword.trim()) {
        return it.rel.toLowerCase().includes(pathKeyword.trim().toLowerCase());
      }
      return true;
    });
  }, [diffResult, statusFilter, pathKeyword]);

  const statusCounts = useMemo(() => {
    const counts: Record<SyncDiffItem['status'], number> = {
      only_src: 0,
      only_dst: 0,
      src_newer: 0,
      dst_newer: 0,
      conflict: 0,
    };
    for (const it of diffResult?.items || []) {
      if (it.status in counts) counts[it.status]++;
    }
    return counts;
  }, [diffResult]);

  const toggleSelectRel = (rel: string) => {
    setSelectedRels((prev) => {
      const next = new Set(prev);
      if (next.has(rel)) next.delete(rel);
      else next.add(rel);
      return next;
    });
  };

  const toggleSelectAllFiltered = () => {
    const allSelected =
      filteredItems.length > 0 && filteredItems.every((it) => selectedRels.has(it.rel));
    setSelectedRels((prev) => {
      const next = new Set(prev);
      if (allSelected) {
        for (const it of filteredItems) next.delete(it.rel);
      } else {
        for (const it of filteredItems) next.add(it.rel);
      }
      return next;
    });
  };

  const handleRunInstantSync = async (direction: 'src_to_dst' | 'two_way') => {
    if (!srcDeviceId || !dstDeviceId) return;
    const files = Array.from(selectedRels);
    if (diffResult && diffResult.items.length > 0 && files.length === 0) {
      onToast?.('请至少勾选一个要同步的文件项');
      return;
    }
    setSyncRunning(true);
    try {
      const res = await fetchApi<{ ok: boolean; run: SyncRun }>('/api/sync/run', {
        method: 'POST',
        body: JSON.stringify({
          src_device_id: srcDeviceId,
          src_path: srcPath.trim(),
          dst_device_id: dstDeviceId,
          dst_path: dstPath.trim(),
          direction,
          files: files.length > 0 ? files : undefined,
          excludes: parseExcludes(excludesRaw),
          backup_trash: backupTrash,
          delete_extra: direction === 'src_to_dst' ? deleteExtra : false,
        }),
      });
      setLastRun(res.run);
      onToast?.(
        direction === 'two_way' ? '双向合并同步完成' : '源 → 目标同步完成'
      );
      // Re-run diff automatically to reflect clean state
      handleRunDiff();
    } catch (err: any) {
      onToast?.(err?.message || '执行同步失败');
    } finally {
      setSyncRunning(false);
    }
  };

  const openNewJobFromCurrent = () => {
    const sDev = deviceMap.get(srcDeviceId);
    const dDev = deviceMap.get(dstDeviceId);
    setEditingJobId(null);
    setJobName(sDev && dDev ? `${sDev.name} → ${dDev.name}` : '新建跨设备同步');
    setJobSrcDev(srcDeviceId || onlineDevices[0]?.id || devices[0]?.id || '');
    setJobSrcPath(srcPath || '~/Desktop');
    setJobDstDev(dstDeviceId || onlineDevices[1]?.id || devices[1]?.id || '');
    setJobDstPath(dstPath || '~/Desktop');
    setJobMode('one_way');
    setJobSchedule('1h');
    setJobExcludes(excludesRaw);
    setJobBackupTrash(backupTrash);
    setJobDeleteExtra(deleteExtra);
    setJobEnabled(true);
    setShowJobForm(true);
    setSubTab('jobs');
  };

  const openEditJob = (job: SyncJob) => {
    setEditingJobId(job.id);
    setJobName(job.name);
    setJobSrcDev(job.src_device_id);
    setJobSrcPath(job.src_path);
    setJobDstDev(job.dst_device_id);
    setJobDstPath(job.dst_path);
    setJobMode(job.mode);
    setJobSchedule(job.schedule);
    setJobExcludes((job.excludes || []).join(', '));
    setJobBackupTrash(Boolean(job.backup_trash));
    setJobDeleteExtra(Boolean(job.delete_extra));
    setJobEnabled(Boolean(job.enabled));
    setShowJobForm(true);
  };

  const handleSaveJob = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!jobName.trim() || !jobSrcDev || !jobDstDev || !jobSrcPath.trim() || !jobDstPath.trim()) {
      onToast?.('请完整填写任务名称、源/目标设备与目录路径');
      return;
    }
    setSavingJob(true);
    try {
      const payload = {
        name: jobName.trim(),
        src_device_id: jobSrcDev,
        src_path: jobSrcPath.trim(),
        dst_device_id: jobDstDev,
        dst_path: jobDstPath.trim(),
        mode: jobMode,
        excludes: parseExcludes(jobExcludes),
        schedule: jobSchedule,
        backup_trash: jobBackupTrash,
        delete_extra: jobDeleteExtra,
        enabled: jobEnabled,
      };
      if (editingJobId) {
        await fetchApi(`/api/sync/jobs/${editingJobId}`, {
          method: 'PATCH',
          body: JSON.stringify(payload),
        });
        onToast?.('同步任务已更新');
      } else {
        await fetchApi('/api/sync/jobs', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        onToast?.('定时同步任务已创建');
      }
      setShowJobForm(false);
      setEditingJobId(null);
      await loadJobsAndRuns();
    } catch (err: any) {
      onToast?.(err?.message || '保存同步任务失败');
    } finally {
      setSavingJob(false);
    }
  };

  const handleToggleJobEnabled = async (job: SyncJob) => {
    try {
      await fetchApi(`/api/sync/jobs/${job.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: !job.enabled }),
      });
      setJobs((prev) => prev.map((j) => (j.id === job.id ? { ...j, enabled: !j.enabled } : j)));
      onToast?.(!job.enabled ? `已启用「${job.name}」` : `已暂停「${job.name}」`);
    } catch (err: any) {
      onToast?.(err?.message || '切换任务状态失败');
    }
  };

  const handleRunJobNow = async (job: SyncJob) => {
    setRunningJobId(job.id);
    try {
      const res = await fetchApi<{ ok: boolean; run: SyncRun }>('/api/sync/run', {
        method: 'POST',
        body: JSON.stringify({ job_id: job.id }),
      });
      onToast?.(`任务「${job.name}」执行完成`);
      if (res.run) setRuns((prev) => [res.run, ...prev]);
      await loadJobsAndRuns();
    } catch (err: any) {
      onToast?.(err?.message || '运行同步任务失败');
    } finally {
      setRunningJobId(null);
    }
  };

  const handleDeleteJob = async (job: SyncJob) => {
    if (!window.confirm(`确定删除定时同步任务「${job.name}」吗？`)) return;
    try {
      await fetchApi(`/api/sync/jobs/${job.id}`, { method: 'DELETE' });
      onToast?.('同步任务已删除');
      await loadJobsAndRuns();
    } catch (err: any) {
      onToast?.(err?.message || '删除失败');
    }
  };

  const renderRouteBadge = (route?: string) => {
    if (!route) return null;
    const isLan = route.toLowerCase().includes('lan') || route.toLowerCase().includes('direct');
    return (
      <span
        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] border ${
          isLan
            ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
            : 'border-border bg-secondary text-foreground/90'
        }`}
      >
        {isLan ? <Zap className="w-3 h-3" /> : <Wifi className="w-3 h-3" />}
        {isLan ? 'LAN 直连' : 'Relay 中继'}
      </span>
    );
  };

  return (
    <div className="space-y-5">
      {/* Header & Sub-tab switcher */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-white flex items-center gap-2">
            <FolderSync className="w-4 h-4 text-foreground/90" />
            跨设备文件夹对比 & 定时同步
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">
            支持同局域网满速直连与跨网 Relay 加密中继，自动跳过忽略目录并支持覆盖前回收站保护
          </p>
        </div>

        <div className="inline-flex rounded-xl bg-slate-900 p-1 border border-slate-800 self-start">
          <button
            onClick={() => setSubTab('diff')}
            className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-medium transition ${
              subTab === 'diff' ? 'bg-primary text-primary-foreground' : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <ArrowLeftRight className="w-3.5 h-3.5" />
            即时目录对比 & 同步
          </button>
          <button
            onClick={() => setSubTab('jobs')}
            className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-medium transition ${
              subTab === 'jobs' ? 'bg-primary text-primary-foreground' : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Clock className="w-3.5 h-3.5" />
            定时同步任务 & 历史
          </button>
        </div>
      </div>

      {/* SUB-TAB 1: Instant Diff & Sync */}
      {subTab === 'diff' && (
        <div className="space-y-4">
          <div className="rounded-2xl border border-slate-800 bg-card p-4 sm:p-5 space-y-4">
            <div className="grid grid-cols-1 lg:grid-cols-[1fr_auto_1fr] gap-3 items-end">
              {/* Source */}
              <div className="space-y-2 rounded-xl border border-slate-800/90 bg-slate-900/50 p-3.5">
                <div className="text-[11px] font-medium text-foreground/90 uppercase tracking-wide">
                  源端 (Source)
                </div>
                <select
                  value={srcDeviceId}
                  onChange={(e) => setSrcDeviceId(e.target.value)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 focus:border-foreground/40 focus:outline-none"
                >
                  <option value="">选择源设备...</option>
                  {devices.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.online ? '🟢 ' : '⚫ '}
                      {d.name} ({d.os})
                    </option>
                  ))}
                </select>
                <input
                  value={srcPath}
                  onChange={(e) => setSrcPath(e.target.value)}
                  placeholder="例如：G:\code 或 ~/Desktop"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 placeholder-slate-500 focus:border-foreground/40 focus:outline-none"
                />
                <div className="flex flex-wrap gap-1">
                  {['~/Desktop', '~/Documents', 'G:\\code', '/home'].map((p) => (
                    <button
                      key={p}
                      type="button"
                      onClick={() => setSrcPath(p)}
                      className="px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-[10px] font-mono text-slate-300 transition"
                    >
                      {p}
                    </button>
                  ))}
                </div>
              </div>

              {/* Swap button */}
              <div className="flex justify-center">
                <button
                  type="button"
                  onClick={handleSwapEndpoints}
                  title="互换源端与目标端"
                  className="p-2.5 rounded-xl border border-slate-700 bg-slate-800/80 hover:bg-slate-700 text-slate-300 hover:text-white transition"
                >
                  <ArrowLeftRight className="w-4 h-4" />
                </button>
              </div>

              {/* Target */}
              <div className="space-y-2 rounded-xl border border-slate-800/90 bg-slate-900/50 p-3.5">
                <div className="text-[11px] font-medium text-foreground/90 uppercase tracking-wide">
                  目标端 (Target)
                </div>
                <select
                  value={dstDeviceId}
                  onChange={(e) => setDstDeviceId(e.target.value)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 focus:border-foreground/40 focus:outline-none"
                >
                  <option value="">选择目标设备...</option>
                  {devices.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.online ? '🟢 ' : '⚫ '}
                      {d.name} ({d.os})
                    </option>
                  ))}
                </select>
                <input
                  value={dstPath}
                  onChange={(e) => setDstPath(e.target.value)}
                  placeholder="例如：~/Backup/code 或 /data/sync"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 placeholder-slate-500 focus:border-foreground/40 focus:outline-none"
                />
                <div className="flex flex-wrap gap-1">
                  {['~/Desktop', '~/Documents', 'D:\\sync', '/srv/sync'].map((p) => (
                    <button
                      key={p}
                      type="button"
                      onClick={() => setDstPath(p)}
                      className="px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-[10px] font-mono text-slate-300 transition"
                    >
                      {p}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* Excludes & options */}
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 pt-1">
              <div className="flex-1 flex flex-col sm:flex-row sm:items-center gap-2.5">
                <div className="flex-1">
                  <input
                    value={excludesRaw}
                    onChange={(e) => setExcludesRaw(e.target.value)}
                    placeholder="忽略规则（逗号分隔）：.git, node_modules, dist"
                    className="w-full rounded-lg border border-slate-700/80 bg-slate-950/90 px-3 py-1.5 text-xs text-slate-200 placeholder-slate-500 focus:border-foreground/40 focus:outline-none"
                  />
                </div>
                <label className="inline-flex items-center gap-1.5 text-xs text-slate-300 shrink-0 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={useSha256}
                    onChange={(e) => setUseSha256(e.target.checked)}
                    className="rounded border-slate-600"
                  />
                  SHA-256 精确校验
                </label>
                <label className="inline-flex items-center gap-1.5 text-xs text-slate-300 shrink-0 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={backupTrash}
                    onChange={(e) => setBackupTrash(e.target.checked)}
                    className="rounded border-slate-600"
                  />
                  覆盖前备份回收站
                </label>
                <label className="inline-flex items-center gap-1.5 text-xs text-slate-300 shrink-0 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={deleteExtra}
                    onChange={(e) => setDeleteExtra(e.target.checked)}
                    className="rounded border-slate-600"
                  />
                  清理目标多余项
                </label>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={openNewJobFromCurrent}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-slate-700 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium transition"
                >
                  <Save className="w-3.5 h-3.5" />
                  存为定时任务
                </button>
                <button
                  type="button"
                  disabled={diffLoading}
                  onClick={handleRunDiff}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-primary hover:bg-primary disabled:opacity-50 text-primary-foreground text-xs font-semibold shadow-lg shadow-sm transition"
                >
                  {diffLoading ? (
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Search className="w-3.5 h-3.5" />
                  )}
                  开始对比 Diff
                </button>
              </div>
            </div>
          </div>

          {/* Last Sync Run Result Banner */}
          {lastRun && (
            <div
              className={`rounded-2xl border p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                lastRun.status === 'error'
                  ? 'border-rose-500/40 bg-rose-500/10 text-rose-200'
                  : 'border-emerald-500/35 bg-emerald-500/10 text-emerald-200'
              }`}
            >
              <div className="flex items-start gap-2.5">
                {lastRun.status === 'error' ? (
                  <AlertTriangle className="w-4 h-4 text-rose-400 mt-0.5 shrink-0" />
                ) : (
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 mt-0.5 shrink-0" />
                )}
                <div className="text-xs space-y-1">
                  <div className="font-semibold flex flex-wrap items-center gap-2">
                    <span>
                      {lastRun.status === 'error' ? '同步出现错误' : '同步执行完成'}
                    </span>
                    {renderRouteBadge(lastRun.route)}
                    {lastRun.duration_ms !== undefined && (
                      <span className="font-mono text-[11px] opacity-80">
                        耗时 {(lastRun.duration_ms / 1000).toFixed(2)}s
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] opacity-90 flex flex-wrap gap-3">
                    <span>传输文件：{lastRun.copied_count ?? 0} 个</span>
                    <span>总流量：{formatBytes(lastRun.bytes_transferred)}</span>
                    {Boolean(lastRun.deleted_count) && <span>清理：{lastRun.deleted_count} 个</span>}
                    {Boolean(lastRun.error_count) && (
                      <span className="text-rose-300">失败：{lastRun.error_count} 个</span>
                    )}
                    {lastRun.summary && <span>· {lastRun.summary}</span>}
                    {lastRun.error && <span className="text-rose-300">· {lastRun.error}</span>}
                  </div>
                </div>
              </div>
              <button
                onClick={() => setLastRun(null)}
                className="p-1 rounded hover:bg-black/20 self-start sm:self-center"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* Diff Results Table */}
          {diffResult && (
            <div className="rounded-2xl border border-slate-800 bg-card overflow-hidden">
              <div className="p-4 border-b border-slate-800 space-y-3">
                <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-2 text-xs text-slate-300">
                    <span className="px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-800">
                      源端：<strong className="text-white">{diffResult.src_count}</strong> 项
                    </span>
                    <span className="px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-800">
                      目标：<strong className="text-white">{diffResult.dst_count}</strong> 项
                    </span>
                    <span className="px-2.5 py-1 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-emerald-300">
                      完全一致：<strong>{diffResult.same_count}</strong>
                    </span>
                    <span className="px-2.5 py-1 rounded-lg bg-secondary border border-border text-foreground/90">
                      差异：<strong>{diffResult.items.length}</strong>
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs text-slate-400">
                      已选 <strong className="text-foreground/90">{selectedRels.size}</strong> 项
                    </span>
                    <button
                      type="button"
                      disabled={syncRunning || diffResult.items.length === 0}
                      onClick={() => handleRunInstantSync('src_to_dst')}
                      className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-primary hover:bg-primary disabled:opacity-40 text-primary-foreground text-xs font-semibold transition"
                    >
                      {syncRunning ? (
                        <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <ArrowRight className="w-3.5 h-3.5" />
                      )}
                      源→目标同步
                    </button>
                    <button
                      type="button"
                      disabled={syncRunning || diffResult.items.length === 0}
                      onClick={() => handleRunInstantSync('two_way')}
                      className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-primary hover:bg-primary disabled:opacity-40 text-primary-foreground text-xs font-semibold transition"
                    >
                      <ArrowLeftRight className="w-3.5 h-3.5" />
                      双向合并
                    </button>
                  </div>
                </div>

                {/* Filter pills + search */}
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      onClick={() => setStatusFilter('all')}
                      className={`px-2.5 py-1 rounded-full text-[11px] font-medium border transition ${
                        statusFilter === 'all'
                          ? 'bg-slate-700 text-white border-slate-500'
                          : 'bg-slate-900 text-slate-400 border-slate-800 hover:text-slate-200'
                      }`}
                    >
                      全部 ({diffResult.items.length})
                    </button>
                    {(Object.keys(STATUS_META) as SyncDiffItem['status'][]).map((st) => (
                      <button
                        key={st}
                        onClick={() => setStatusFilter(st)}
                        className={`px-2.5 py-1 rounded-full text-[11px] font-medium border transition ${
                          statusFilter === st
                            ? STATUS_META[st].pillActiveCls
                            : 'bg-slate-900 text-slate-400 border-slate-800 hover:text-slate-200'
                        }`}
                      >
                        {STATUS_META[st].label} ({statusCounts[st]})
                      </button>
                    ))}
                  </div>

                  <div className="relative sm:w-56">
                    <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
                    <input
                      value={pathKeyword}
                      onChange={(e) => setPathKeyword(e.target.value)}
                      placeholder="筛选路径关键字..."
                      className="w-full rounded-lg border border-slate-700/80 bg-slate-950 pl-8 pr-3 py-1 text-xs text-slate-100 placeholder-slate-500 focus:border-foreground/40 focus:outline-none"
                    />
                  </div>
                </div>
              </div>

              <div className="overflow-x-auto max-h-[460px] overflow-y-auto">
                <table className="w-full text-left text-xs">
                  <thead className="sticky top-0 bg-slate-900/95 text-slate-400 border-b border-slate-800 z-10">
                    <tr>
                      <th className="px-3 py-2.5 w-9">
                        <input
                          type="checkbox"
                          checked={
                            filteredItems.length > 0 &&
                            filteredItems.every((it) => selectedRels.has(it.rel))
                          }
                          onChange={toggleSelectAllFiltered}
                        />
                      </th>
                      <th className="px-3 py-2.5">相对路径</th>
                      <th className="px-3 py-2.5 w-28">差异状态</th>
                      <th className="px-3 py-2.5">源端大小 / 修改时间</th>
                      <th className="px-3 py-2.5">目标大小 / 修改时间</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70">
                    {filteredItems.length === 0 ? (
                      <tr>
                        <td colSpan={5} className="px-4 py-10 text-center text-slate-500">
                          {diffResult.items.length === 0
                            ? '🎉 两端目录完全一致，无需同步'
                            : '当前筛选条件下无匹配差异项'}
                        </td>
                      </tr>
                    ) : (
                      filteredItems.map((item) => {
                        const meta = STATUS_META[item.status] || STATUS_META.conflict;
                        return (
                          <tr
                            key={item.rel}
                            onClick={() => toggleSelectRel(item.rel)}
                            className="hover:bg-slate-800/35 cursor-pointer"
                          >
                            <td className="px-3 py-2" onClick={(e) => e.stopPropagation()}>
                              <input
                                type="checkbox"
                                checked={selectedRels.has(item.rel)}
                                onChange={() => toggleSelectRel(item.rel)}
                              />
                            </td>
                            <td className="px-3 py-2 font-mono text-slate-200 max-w-md truncate">
                              <span className="inline-flex items-center gap-1.5">
                                {item.is_dir ? (
                                  <Folder className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                                ) : (
                                  <FileIcon className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                                )}
                                <span className="truncate" title={item.rel}>
                                  {item.rel}
                                </span>
                              </span>
                            </td>
                            <td className="px-3 py-2">
                              <span
                                className={`inline-flex px-2 py-0.5 rounded-full text-[11px] border ${meta.badgeCls}`}
                              >
                                {meta.label}
                              </span>
                            </td>
                            <td className="px-3 py-2 font-mono text-[11px] text-slate-300">
                              {item.src_size !== undefined || item.src_mtime ? (
                                <div>
                                  <span>{item.is_dir ? '目录' : formatBytes(item.src_size)}</span>
                                  <span className="text-slate-500 ml-2">
                                    {formatMtime(item.src_mtime)}
                                  </span>
                                </div>
                              ) : (
                                <span className="text-slate-600">—</span>
                              )}
                            </td>
                            <td className="px-3 py-2 font-mono text-[11px] text-slate-300">
                              {item.dst_size !== undefined || item.dst_mtime ? (
                                <div>
                                  <span>{item.is_dir ? '目录' : formatBytes(item.dst_size)}</span>
                                  <span className="text-slate-500 ml-2">
                                    {formatMtime(item.dst_mtime)}
                                  </span>
                                </div>
                              ) : (
                                <span className="text-slate-600">—</span>
                              )}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* SUB-TAB 2: Recurring Sync Jobs & History */}
      {subTab === 'jobs' && (
        <div className="space-y-5">
          <div className="flex items-center justify-between">
            <div className="text-sm font-medium text-slate-200">
              定时同步任务 ({jobs.length})
            </div>
            <div className="flex items-center gap-2">
              <button
                onClick={loadJobsAndRuns}
                disabled={loadingJobs}
                className="p-2 rounded-lg border border-slate-700 bg-slate-800 hover:bg-slate-700 text-slate-200 transition"
                title="刷新任务与历史"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingJobs ? 'animate-spin' : ''}`} />
              </button>
              <button
                onClick={() => {
                  setEditingJobId(null);
                  setJobName('');
                  setJobSrcDev(onlineDevices[0]?.id || devices[0]?.id || '');
                  setJobSrcPath('~/Desktop');
                  setJobDstDev(onlineDevices[1]?.id || devices[1]?.id || '');
                  setJobDstPath('~/Desktop');
                  setJobMode('one_way');
                  setJobSchedule('1h');
                  setJobExcludes(DEFAULT_EXCLUDES);
                  setJobBackupTrash(true);
                  setJobDeleteExtra(false);
                  setJobEnabled(true);
                  setShowJobForm((v) => !v);
                }}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-primary hover:bg-primary/90 text-primary-foreground text-xs font-semibold transition"
              >
                <Plus className="w-3.5 h-3.5" />
                新建同步任务
              </button>
            </div>
          </div>

          {showJobForm && (
            <form
              onSubmit={handleSaveJob}
              className="rounded-2xl border border-border bg-card p-4 sm:p-5 space-y-3.5 text-xs"
            >
              <div className="flex items-center justify-between">
                <span className="font-semibold text-white">
                  {editingJobId ? '编辑同步任务' : '创建定时同步任务'}
                </span>
                <button type="button" onClick={() => setShowJobForm(false)}>
                  <X className="w-4 h-4 text-slate-400 hover:text-white" />
                </button>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div>
                  <label className="block text-slate-400 mb-1">任务名称</label>
                  <input
                    value={jobName}
                    onChange={(e) => setJobName(e.target.value)}
                    placeholder="如：工作区代码每小时同步到 NAS"
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100 focus:border-foreground/40 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-slate-400 mb-1">同步模式</label>
                  <select
                    value={jobMode}
                    onChange={(e) => setJobMode(e.target.value as 'one_way' | 'two_way')}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100 focus:border-foreground/40 focus:outline-none"
                  >
                    <option value="one_way">单向镜像 (源 → 目标)</option>
                    <option value="two_way">双向合并 (保留较新版本)</option>
                  </select>
                </div>
                <div>
                  <label className="block text-slate-400 mb-1">执行周期</label>
                  <select
                    value={jobSchedule}
                    onChange={(e) => setJobSchedule(e.target.value as SyncJob['schedule'])}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100 focus:border-foreground/40 focus:outline-none"
                  >
                    {(Object.keys(SCHEDULE_LABELS) as SyncJob['schedule'][]).map((k) => (
                      <option key={k} value={k}>
                        {SCHEDULE_LABELS[k]}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div className="space-y-2 rounded-xl bg-slate-900/60 border border-slate-800 p-3">
                  <div className="text-[11px] text-foreground/90 font-medium">源设备 & 路径</div>
                  <select
                    value={jobSrcDev}
                    onChange={(e) => setJobSrcDev(e.target.value)}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-slate-100"
                  >
                    <option value="">选择源设备...</option>
                    {devices.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.online ? '🟢 ' : '⚫ '}
                        {d.name}
                      </option>
                    ))}
                  </select>
                  <input
                    value={jobSrcPath}
                    onChange={(e) => setJobSrcPath(e.target.value)}
                    placeholder="源目录路径"
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono text-slate-100"
                  />
                </div>
                <div className="space-y-2 rounded-xl bg-slate-900/60 border border-slate-800 p-3">
                  <div className="text-[11px] text-foreground/90 font-medium">目标设备 & 路径</div>
                  <select
                    value={jobDstDev}
                    onChange={(e) => setJobDstDev(e.target.value)}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-slate-100"
                  >
                    <option value="">选择目标设备...</option>
                    {devices.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.online ? '🟢 ' : '⚫ '}
                        {d.name}
                      </option>
                    ))}
                  </select>
                  <input
                    value={jobDstPath}
                    onChange={(e) => setJobDstPath(e.target.value)}
                    placeholder="目标目录路径"
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono text-slate-100"
                  />
                </div>
              </div>

              <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
                <input
                  value={jobExcludes}
                  onChange={(e) => setJobExcludes(e.target.value)}
                  placeholder="排除规则（逗号分隔）"
                  className="flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-slate-200"
                />
                <div className="flex flex-wrap items-center gap-3">
                  <label className="inline-flex items-center gap-1.5 text-slate-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={jobBackupTrash}
                      onChange={(e) => setJobBackupTrash(e.target.checked)}
                    />
                    覆盖前备份回收站
                  </label>
                  <label className="inline-flex items-center gap-1.5 text-slate-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={jobDeleteExtra}
                      onChange={(e) => setJobDeleteExtra(e.target.checked)}
                    />
                    删除目标多余文件
                  </label>
                  <label className="inline-flex items-center gap-1.5 text-slate-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={jobEnabled}
                      onChange={(e) => setJobEnabled(e.target.checked)}
                    />
                    立即启用
                  </label>
                </div>
              </div>

              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setShowJobForm(false)}
                  className="px-3.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={savingJob}
                  className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-primary hover:bg-primary disabled:opacity-50 text-primary-foreground font-semibold"
                >
                  <Save className="w-3.5 h-3.5" />
                  {editingJobId ? '保存修改' : '创建任务'}
                </button>
              </div>
            </form>
          )}

          {/* Jobs list */}
          {jobs.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-slate-700/80 bg-slate-900/40 p-10 text-center text-xs text-slate-400">
              暂无定时同步任务，点击「新建同步任务」或在即时对比页一键保存。
            </div>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-3.5">
              {jobs.map((job) => {
                const sDev = deviceMap.get(job.src_device_id);
                const dDev = deviceMap.get(job.dst_device_id);
                return (
                  <div
                    key={job.id}
                    className={`rounded-2xl border p-4 space-y-3 transition ${
                      job.enabled
                        ? 'border-slate-700/80 bg-secondary/90'
                        : 'border-slate-800 bg-card/70 opacity-75'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <h3 className="font-semibold text-sm text-white truncate">{job.name}</h3>
                          <span className="px-2 py-0.5 rounded-full text-[10px] border border-border bg-secondary text-foreground/90">
                            {SCHEDULE_LABELS[job.schedule] || job.schedule}
                          </span>
                          <span className="px-2 py-0.5 rounded-full text-[10px] border border-border bg-secondary text-foreground/90">
                            {job.mode === 'two_way' ? '双向合并' : '单向同步'}
                          </span>
                        </div>
                        <div className="mt-2 text-[11px] font-mono text-slate-300 space-y-1">
                          <div className="truncate">
                            <span className="text-foreground/90">{sDev?.name || job.src_device_name || job.src_device_id}</span>
                            <span className="text-slate-500"> : </span>
                            <span>{job.src_path}</span>
                          </div>
                          <div className="truncate">
                            <span className="text-foreground/90">{dDev?.name || job.dst_device_name || job.dst_device_id}</span>
                            <span className="text-slate-500"> : </span>
                            <span>{job.dst_path}</span>
                          </div>
                        </div>
                      </div>

                      <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-300 shrink-0 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={job.enabled}
                          onChange={() => handleToggleJobEnabled(job)}
                        />
                        {job.enabled ? '启用' : '暂停'}
                      </label>
                    </div>

                    <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-800/80 text-[11px]">
                      <div className="text-slate-400 truncate">
                        {job.last_run_at
                          ? `上次：${new Date(job.last_run_at).toLocaleString()} ${job.last_status ? `(${job.last_status})` : ''}`
                          : '尚未执行'}
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          disabled={runningJobId === job.id}
                          onClick={() => handleRunJobNow(job)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-primary hover:bg-primary disabled:opacity-50 text-primary-foreground font-medium transition"
                        >
                          {runningJobId === job.id ? (
                            <RefreshCw className="w-3 h-3 animate-spin" />
                          ) : (
                            <Play className="w-3 h-3" />
                          )}
                          立即运行
                        </button>
                        <button
                          onClick={() => openEditJob(job)}
                          className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition"
                          title="编辑任务"
                        >
                          <Edit3 className="w-3.5 h-3.5" />
                        </button>
                        <button
                          onClick={() => handleDeleteJob(job)}
                          className="p-1.5 rounded-lg text-slate-400 hover:text-rose-400 hover:bg-rose-500/10 transition"
                          title="删除任务"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Execution history */}
          <div className="rounded-2xl border border-slate-800 bg-card overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-800 flex items-center justify-between text-xs font-medium text-slate-200">
              <span className="inline-flex items-center gap-1.5">
                <History className="w-3.5 h-3.5 text-foreground/90" />
                同步执行历史记录 ({runs.length})
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-900/70 text-slate-400 border-b border-slate-800">
                  <tr>
                    <th className="px-4 py-2.5">时间</th>
                    <th className="px-4 py-2.5">任务 / 路径</th>
                    <th className="px-4 py-2.5">链路</th>
                    <th className="px-4 py-2.5">文件 / 流量</th>
                    <th className="px-4 py-2.5">状态</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {runs.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-4 py-8 text-center text-slate-500">
                        暂无同步执行历史
                      </td>
                    </tr>
                  ) : (
                    runs.map((r) => (
                      <tr key={r.id} className="hover:bg-slate-800/30">
                        <td className="px-4 py-2.5 font-mono text-slate-400 whitespace-nowrap">
                          {new Date(r.created_at || r.started_at || Date.now()).toLocaleString()}
                        </td>
                        <td className="px-4 py-2.5">
                          <div className="text-slate-200 font-medium">
                            {r.job_name || `${deviceMap.get(r.src_device_id)?.name || r.src_device_id} → ${deviceMap.get(r.dst_device_id)?.name || r.dst_device_id}`}
                          </div>
                          <div className="text-[11px] font-mono text-slate-500 truncate max-w-md">
                            {r.src_path} → {r.dst_path}
                          </div>
                        </td>
                        <td className="px-4 py-2.5 whitespace-nowrap">
                          {renderRouteBadge(r.route) || <span className="text-slate-500">-</span>}
                        </td>
                        <td className="px-4 py-2.5 font-mono text-[11px] text-slate-300 whitespace-nowrap">
                          {r.copied_count ?? 0} 文件 · {formatBytes(r.bytes_transferred)}
                          {r.duration_ms ? ` · ${(r.duration_ms / 1000).toFixed(1)}s` : ''}
                        </td>
                        <td className="px-4 py-2.5">
                          <span
                            className={`px-2 py-0.5 rounded-full text-[11px] border ${
                              r.status === 'error'
                                ? 'border-rose-500/40 bg-rose-500/15 text-rose-300'
                                : r.status === 'partial'
                                ? 'border-amber-500/40 bg-amber-500/15 text-amber-300'
                                : 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                            }`}
                          >
                            {r.status === 'error' ? '失败' : r.status === 'partial' ? '部分完成' : '成功'}
                          </span>
                          {r.error && (
                            <div className="text-[10px] text-rose-300 mt-0.5 max-w-xs truncate" title={r.error}>
                              {r.error}
                            </div>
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
    </div>
  );
};
