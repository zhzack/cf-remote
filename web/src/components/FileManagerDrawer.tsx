import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  X,
  ArrowUp,
  RefreshCw,
  FolderPlus,
  HardDrive,
  Upload,
  Download,
  Trash2,
  Folder,
  File as FileIcon,
  Search,
  Check,
  AlertCircle,
  FolderOpen,
  ArrowUpFromLine,
  ArrowDownToLine,
  Copy,
} from 'lucide-react';
import {
  FileTransferProgress,
  RemoteFileEntry,
  RemoteFileListResult,
  RemoteRTCClient,
} from '../lib/rtcClient';

interface FileManagerDrawerProps {
  open: boolean;
  onClose: () => void;
  client: RemoteRTCClient | null;
  filesReady: boolean;
  deviceName: string;
  isWindowsHint?: boolean;
}

interface TransferItem extends FileTransferProgress {
  status: 'active' | 'done' | 'error';
  error?: string;
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '-';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(mb >= 100 ? 1 : 2)} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(2)} GB`;
}

function formatModTime(ts: number): string {
  if (!ts || ts <= 0) return '';
  const ms = ts > 1e12 ? ts : ts * 1000;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function joinRemotePath(base: string, name: string, sep: string): string {
  if (!base || base === '__DRIVES__') return name;
  const trimmed = base.endsWith(sep) ? base : `${base}${sep}`;
  return `${trimmed}${name}`;
}

export const FileManagerDrawer: React.FC<FileManagerDrawerProps> = ({
  open,
  onClose,
  client,
  filesReady,
  deviceName,
  isWindowsHint = false,
}) => {
  const [dirResult, setDirResult] = useState<RemoteFileListResult | null>(null);
  const [currentPath, setCurrentPath] = useState<string>('');
  const [loading, setLoading] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string>('');
  const [searchQuery, setSearchQuery] = useState<string>('');

  const [showMkdir, setShowMkdir] = useState<boolean>(false);
  const [mkdirName, setMkdirName] = useState<string>('');
  const [mkdirBusy, setMkdirBusy] = useState<boolean>(false);

  const [confirmDeletePath, setConfirmDeletePath] = useState<string>('');
  const [deletingPath, setDeletingPath] = useState<string>('');
  const [copiedPath, setCopiedPath] = useState<boolean>(false);

  const [dragOver, setDragOver] = useState<boolean>(false);
  const dragDepthRef = useRef<number>(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [transfers, setTransfers] = useState<TransferItem[]>([]);
  const loadedOnceRef = useRef<boolean>(false);

  const isWindows = dirResult ? dirResult.is_windows : isWindowsHint;
  const sep = dirResult?.sep || (isWindows ? '\\' : '/');

  const upsertTransfer = useCallback((item: TransferItem) => {
    setTransfers((prev) => {
      const idx = prev.findIndex((t) => t.reqId === item.reqId);
      if (idx === -1) return [item, ...prev].slice(0, 12);
      const next = [...prev];
      next[idx] = item;
      return next;
    });
  }, []);

  const removeTransfer = useCallback((reqId: string) => {
    setTransfers((prev) => prev.filter((t) => t.reqId !== reqId));
  }, []);

  const loadDir = useCallback(
    async (targetPath?: string) => {
      if (!client || !filesReady) return;
      setLoading(true);
      setErrorMsg('');
      setConfirmDeletePath('');
      try {
        const res = await client.listFiles(targetPath);
        setDirResult(res);
        setCurrentPath(res.path);
        loadedOnceRef.current = true;
      } catch (e: any) {
        setErrorMsg(e?.message || '读取远端目录失败');
      } finally {
        setLoading(false);
      }
    },
    [client, filesReady]
  );

  // Auto-load initial directory when drawer opens and channel becomes ready
  useEffect(() => {
    if (open && client && filesReady && !loadedOnceRef.current) {
      loadDir('');
    }
  }, [open, client, filesReady, loadDir]);

  // Reset loaded state when client changes
  useEffect(() => {
    loadedOnceRef.current = false;
    setDirResult(null);
    setCurrentPath('');
    setErrorMsg('');
    setConfirmDeletePath('');
  }, [client]);

  const handleCreateDir = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = mkdirName.trim();
    if (!clean || !client || !filesReady) return;
    if (currentPath === '__DRIVES__') {
      setErrorMsg('请先进入具体磁盘后再新建文件夹');
      return;
    }
    setMkdirBusy(true);
    setErrorMsg('');
    try {
      const target = joinRemotePath(currentPath, clean, sep);
      await client.mkdir(target);
      setMkdirName('');
      setShowMkdir(false);
      await loadDir(currentPath);
    } catch (e: any) {
      setErrorMsg(e?.message || '新建文件夹失败');
    } finally {
      setMkdirBusy(false);
    }
  };

  const handleDelete = async (entry: RemoteFileEntry) => {
    if (!client || !filesReady) return;
    setDeletingPath(entry.path);
    setErrorMsg('');
    try {
      await client.deleteFile(entry.path);
      setConfirmDeletePath('');
      await loadDir(currentPath);
    } catch (e: any) {
      setErrorMsg(e?.message || `删除 ${entry.name} 失败`);
    } finally {
      setDeletingPath('');
    }
  };

  const handleDownload = async (entry: RemoteFileEntry) => {
    if (!client || !filesReady || entry.is_dir) return;
    const tempId = `dl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    let activeReqId = tempId;
    upsertTransfer({
      reqId: tempId,
      direction: 'download',
      name: entry.name,
      doneBytes: 0,
      totalBytes: entry.size,
      speedMBps: 0,
      status: 'active',
    });

    try {
      const { name, blob } = await client.downloadFile(entry.path, (p) => {
        if (activeReqId !== p.reqId) {
          removeTransfer(activeReqId);
          activeReqId = p.reqId;
        }
        upsertTransfer({ ...p, status: 'active' });
      });

      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = name || entry.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 5000);

      upsertTransfer({
        reqId: activeReqId,
        direction: 'download',
        name: name || entry.name,
        doneBytes: blob.size,
        totalBytes: blob.size,
        speedMBps: 0,
        status: 'done',
      });
      window.setTimeout(() => removeTransfer(activeReqId), 4500);
    } catch (e: any) {
      upsertTransfer({
        reqId: activeReqId,
        direction: 'download',
        name: entry.name,
        doneBytes: 0,
        totalBytes: entry.size,
        speedMBps: 0,
        status: 'error',
        error: e?.message || '下载失败',
      });
    }
  };

  const uploadFilesList = async (files: FileList | File[]) => {
    if (!client || !filesReady) {
      setErrorMsg('文件传输通道尚未就绪');
      return;
    }
    const list = Array.from(files);
    if (list.length === 0) return;

    const targetDir = currentPath && currentPath !== '__DRIVES__' ? currentPath : '';
    let uploadedAny = false;

    for (const file of list) {
      const tempId = `ul_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      let activeReqId = tempId;
      upsertTransfer({
        reqId: tempId,
        direction: 'upload',
        name: file.name,
        doneBytes: 0,
        totalBytes: file.size,
        speedMBps: 0,
        status: 'active',
      });

      try {
        await client.uploadFile(file, targetDir, (p) => {
          if (activeReqId !== p.reqId) {
            removeTransfer(activeReqId);
            activeReqId = p.reqId;
          }
          upsertTransfer({ ...p, status: 'active' });
        });
        uploadedAny = true;
        upsertTransfer({
          reqId: activeReqId,
          direction: 'upload',
          name: file.name,
          doneBytes: file.size,
          totalBytes: file.size,
          speedMBps: 0,
          status: 'done',
        });
        window.setTimeout(() => removeTransfer(activeReqId), 4500);
      } catch (e: any) {
        upsertTransfer({
          reqId: activeReqId,
          direction: 'upload',
          name: file.name,
          doneBytes: 0,
          totalBytes: file.size,
          speedMBps: 0,
          status: 'error',
          error: e?.message || '上传失败',
        });
      }
    }

    if (uploadedAny) {
      await loadDir(currentPath);
    }
  };

  const filteredEntries = useMemo(() => {
    const raw = dirResult?.entries || [];
    const q = searchQuery.trim().toLowerCase();
    const list = q ? raw.filter((e) => e.name.toLowerCase().includes(q)) : raw;
    return [...list].sort((a, b) => {
      if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    });
  }, [dirResult, searchQuery]);

  if (!open) return null;

  const isDrivesView = currentPath === '__DRIVES__';

  return (
    <div
      onMouseDown={(e) => e.stopPropagation()}
      onMouseUp={(e) => e.stopPropagation()}
      onMouseMove={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.stopPropagation()}
      onDragEnter={(e) => {
        e.preventDefault();
        e.stopPropagation();
        if (e.dataTransfer?.types?.includes('Files')) {
          dragDepthRef.current += 1;
          setDragOver(true);
        }
      }}
      onDragOver={(e) => {
        e.preventDefault();
        e.stopPropagation();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      }}
      onDragLeave={(e) => {
        e.preventDefault();
        e.stopPropagation();
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (dragDepthRef.current === 0) setDragOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        e.stopPropagation();
        dragDepthRef.current = 0;
        setDragOver(false);
        if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
          uploadFilesList(e.dataTransfer.files);
        }
      }}
      className="fixed top-0 right-0 bottom-0 z-50 w-[420px] max-w-[95vw] flex flex-col border-l border-slate-700/80 bg-background/98 backdrop-blur-xl shadow-2xl text-xs select-text"
    >
      {/* Hidden multi-file input */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            uploadFilesList(e.target.files);
          }
          e.target.value = '';
        }}
      />

      {/* Drawer Drag-and-Drop Overlay */}
      {dragOver && (
        <div className="pointer-events-none absolute inset-2 z-30 rounded-2xl border-2 border-dashed border-foreground/50 bg-muted/60 backdrop-blur-sm flex flex-col items-center justify-center gap-2.5 px-6 text-center">
          <div className="w-12 h-12 rounded-2xl bg-secondary border border-border flex items-center justify-center text-foreground/90">
            <Upload className="w-6 h-6" />
          </div>
          <div className="text-sm font-semibold text-white">松开即可上传到当前目录</div>
          <div className="font-mono text-[11px] text-foreground/90/90 break-all max-w-full">
            {isDrivesView ? '远端默认目录' : currentPath || '默认目录'}
          </div>
        </div>
      )}

      {/* Header */}
      <div className="px-4 py-3 border-b border-slate-800 bg-card flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-7 h-7 rounded-lg bg-secondary border border-border flex items-center justify-center text-foreground/90 shrink-0">
            <FolderOpen className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="font-semibold text-white text-xs truncate">远端文件管理</span>
              <span
                className={`px-1.5 py-0.5 rounded-full text-[10px] border shrink-0 ${
                  filesReady
                    ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                    : 'border-amber-500/40 bg-amber-500/15 text-amber-300'
                }`}
              >
                {filesReady ? 'P2P 就绪' : '通道连接中'}
              </span>
            </div>
            <div className="text-[10px] text-slate-400 truncate">{deviceName}</div>
          </div>
        </div>
        <button
          onClick={onClose}
          className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition"
          title="关闭文件管理"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Path Bar & Action Toolbar */}
      <div className="px-3.5 py-2.5 border-b border-slate-800/90 bg-card space-y-2 shrink-0">
        {/* Current Path Display */}
        <div className="flex items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-950/90 px-2.5 py-1.5">
          <span className="font-mono text-[11px] text-slate-200 truncate flex-1" title={currentPath || '/'}>
            {isDrivesView ? '此电脑 (Windows 磁盘列表)' : currentPath || '正在读取默认目录...'}
          </span>
          {currentPath && !isDrivesView && (
            <button
              type="button"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(currentPath);
                  setCopiedPath(true);
                  window.setTimeout(() => setCopiedPath(false), 1500);
                } catch {}
              }}
              className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-200 shrink-0"
              title="复制当前路径"
            >
              {copiedPath ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
            </button>
          )}
        </div>

        {/* Toolbar Buttons */}
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={!filesReady || loading || !dirResult?.parent}
            onClick={() => dirResult?.parent && loadDir(dirResult.parent)}
            className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg border border-slate-700/80 bg-slate-800/90 hover:bg-slate-700 disabled:opacity-40 text-slate-200 text-[11px] transition"
            title="返回上级目录"
          >
            <ArrowUp className="w-3.5 h-3.5" />
            <span>上级目录</span>
          </button>

          <button
            type="button"
            disabled={!filesReady || loading}
            onClick={() => loadDir(currentPath)}
            className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg border border-slate-700/80 bg-slate-800/90 hover:bg-slate-700 disabled:opacity-40 text-slate-200 text-[11px] transition"
            title="刷新当前目录"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin text-foreground/90' : ''}`} />
            <span>刷新</span>
          </button>

          <button
            type="button"
            disabled={!filesReady || isDrivesView}
            onClick={() => setShowMkdir((v) => !v)}
            className={`inline-flex items-center gap-1 px-2 py-1.5 rounded-lg border text-[11px] transition disabled:opacity-40 ${
              showMkdir
                ? 'border-border bg-primary text-primary-foreground'
                : 'border-slate-700/80 bg-slate-800/90 hover:bg-slate-700 text-slate-200'
            }`}
            title="在当前目录新建文件夹"
          >
            <FolderPlus className="w-3.5 h-3.5" />
            <span>新建</span>
          </button>

          {isWindows && (
            <button
              type="button"
              disabled={!filesReady || loading}
              onClick={() => loadDir('__DRIVES__')}
              className={`inline-flex items-center gap-1 px-2 py-1.5 rounded-lg border text-[11px] transition disabled:opacity-40 ${
                isDrivesView
                  ? 'border-amber-500/60 bg-amber-500/20 text-amber-200'
                  : 'border-slate-700/80 bg-slate-800/90 hover:bg-slate-700 text-amber-300'
              }`}
              title="查看 Windows 所有磁盘分区"
            >
              <HardDrive className="w-3.5 h-3.5" />
              <span>磁盘</span>
            </button>
          )}

          <button
            type="button"
            disabled={!filesReady}
            onClick={() => fileInputRef.current?.click()}
            className="ml-auto inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-primary hover:bg-primary disabled:opacity-40 text-primary-foreground text-[11px] font-medium transition"
            title="选择本地文件上传到当前目录（也支持直接拖拽进此窗口）"
          >
            <Upload className="w-3.5 h-3.5" />
            <span>上传文件</span>
          </button>
        </div>

        {/* Inline Mkdir Form */}
        {showMkdir && (
          <form onSubmit={handleCreateDir} className="flex items-center gap-1.5 pt-0.5">
            <input
              autoFocus
              type="text"
              value={mkdirName}
              onChange={(e) => setMkdirName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  setShowMkdir(false);
                  setMkdirName('');
                }
              }}
              placeholder="输入新文件夹名称..."
              className="flex-1 rounded-lg border border-border bg-slate-950 px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-foreground/40"
            />
            <button
              type="submit"
              disabled={mkdirBusy || !mkdirName.trim()}
              className="px-2.5 py-1.5 rounded-lg bg-primary hover:bg-primary disabled:opacity-40 text-primary-foreground text-[11px] font-medium shrink-0"
            >
              {mkdirBusy ? '创建中' : '创建'}
            </button>
            <button
              type="button"
              onClick={() => {
                setShowMkdir(false);
                setMkdirName('');
              }}
              className="px-2 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-[11px] shrink-0"
            >
              取消
            </button>
          </form>
        )}

        {/* Search Filter */}
        <div className="relative">
          <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="过滤当前目录文件或文件夹..."
            className="w-full rounded-lg border border-slate-800 bg-slate-950/80 pl-8 pr-7 py-1.5 text-xs text-slate-200 placeholder:text-slate-500 focus:border-foreground/40/70 focus:outline-none"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-200"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Error Banner */}
      {errorMsg && (
        <div className="mx-3.5 mt-2.5 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-200 flex items-center justify-between gap-2 shrink-0">
          <span className="inline-flex items-center gap-1.5 min-w-0">
            <AlertCircle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
            <span className="truncate">{errorMsg}</span>
          </span>
          <button onClick={() => setErrorMsg('')} className="text-rose-300 hover:text-white shrink-0">
            <X className="w-3 h-3" />
          </button>
        </div>
      )}

      {/* File / Folder List */}
      <div className="flex-1 min-h-0 overflow-y-auto px-2.5 py-2 space-y-0.5">
        {!filesReady ? (
          <div className="h-full flex flex-col items-center justify-center text-center px-6 gap-2.5 text-slate-400">
            <div className="w-6 h-6 rounded-full border-2 border-foreground border-t-transparent animate-spin" />
            <div className="text-xs text-slate-300">等待 P2P 文件通道就绪...</div>
            <div className="text-[11px] text-slate-500">
              如果长时间未就绪，请确保远端 Agent 已升级至支持文件传输的最新版本。
            </div>
          </div>
        ) : loading && !dirResult ? (
          <div className="h-40 flex items-center justify-center gap-2 text-slate-400">
            <RefreshCw className="w-4 h-4 animate-spin text-foreground/90" />
            <span>正在加载远端文件列表...</span>
          </div>
        ) : filteredEntries.length === 0 ? (
          <div className="h-48 flex flex-col items-center justify-center text-center gap-2 text-slate-500">
            <FolderOpen className="w-8 h-8 text-slate-700" />
            <div>{searchQuery ? '没有匹配的文件或文件夹' : '当前目录为空（可将本地文件拖入此处上传）'}</div>
          </div>
        ) : (
          filteredEntries.map((entry) => {
            const isConfirming = confirmDeletePath === entry.path;
            const isDeleting = deletingPath === entry.path;
            const isDriveItem = isDrivesView || /^[A-Za-z]:\\?$/.test(entry.name);
            return (
              <div
                key={entry.path || entry.name}
                className="group flex items-center gap-2.5 px-2.5 py-2 rounded-xl hover:bg-card border border-transparent hover:border-slate-800/90 transition"
              >
                {/* Icon + Name + Meta */}
                <button
                  type="button"
                  onClick={() => {
                    if (entry.is_dir) loadDir(entry.path);
                  }}
                  className={`flex-1 min-w-0 flex items-center gap-2.5 text-left ${
                    entry.is_dir ? 'cursor-pointer' : 'cursor-default'
                  }`}
                >
                  <div
                    className={`w-7 h-7 rounded-lg flex items-center justify-center shrink-0 border ${
                      isDriveItem
                        ? 'bg-amber-500/15 border-amber-500/30 text-amber-300'
                        : entry.is_dir
                        ? 'bg-secondary border-border text-foreground/90'
                        : 'bg-slate-800/80 border-slate-700/70 text-slate-300'
                    }`}
                  >
                    {isDriveItem ? (
                      <HardDrive className="w-3.5 h-3.5" />
                    ) : entry.is_dir ? (
                      <Folder className="w-3.5 h-3.5" />
                    ) : (
                      <FileIcon className="w-3.5 h-3.5" />
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div
                      className={`text-xs truncate ${
                        entry.is_dir ? 'text-slate-100 font-medium group-hover:text-foreground/90' : 'text-slate-200'
                      }`}
                      title={entry.name}
                    >
                      {entry.name}
                    </div>
                    <div className="flex items-center gap-2 text-[10px] text-slate-500 font-mono mt-0.5">
                      <span>{entry.is_dir ? (isDriveItem ? '本地磁盘' : '文件夹') : formatSize(entry.size)}</span>
                      {entry.mod_time > 0 && (
                        <>
                          <span>·</span>
                          <span>{formatModTime(entry.mod_time)}</span>
                        </>
                      )}
                    </div>
                  </div>
                </button>

                {/* Row Hover Actions */}
                <div className="flex items-center gap-1 shrink-0">
                  {isConfirming ? (
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        disabled={isDeleting}
                        onClick={() => handleDelete(entry)}
                        className="px-2 py-1 rounded-md bg-rose-600 hover:bg-rose-500 disabled:opacity-50 text-white text-[10px] font-medium"
                      >
                        {isDeleting ? '删除中' : '确认删'}
                      </button>
                      <button
                        type="button"
                        disabled={isDeleting}
                        onClick={() => setConfirmDeletePath('')}
                        className="px-1.5 py-1 rounded-md bg-slate-800 hover:bg-slate-700 text-slate-300 text-[10px]"
                      >
                        取消
                      </button>
                    </div>
                  ) : (
                    <div className="flex items-center gap-1 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity">
                      {!entry.is_dir && (
                        <button
                          type="button"
                          onClick={() => handleDownload(entry)}
                          className="p-1.5 rounded-lg bg-emerald-500/15 hover:bg-emerald-600 text-emerald-300 hover:text-white border border-emerald-500/30 transition"
                          title={`下载 ${entry.name}`}
                        >
                          <Download className="w-3.5 h-3.5" />
                        </button>
                      )}
                      {!isDriveItem && (
                        <button
                          type="button"
                          onClick={() => setConfirmDeletePath(entry.path)}
                          className="p-1.5 rounded-lg bg-rose-500/10 hover:bg-rose-600 text-rose-300 hover:text-white border border-rose-500/25 transition"
                          title={`删除 ${entry.name}`}
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Dropzone Hint Footer (when no active transfers) */}
      {transfers.length === 0 ? (
        <div className="px-3.5 py-2.5 border-t border-slate-800/90 bg-card text-[11px] text-slate-500 flex items-center justify-between shrink-0">
          <span>支持直接拖拽本地文件到此面板上传</span>
          <span className="font-mono text-slate-400">{filteredEntries.length} 项</span>
        </div>
      ) : (
        /* Bottom Active Transfers Panel */
        <div className="border-t border-slate-800 bg-card px-3.5 py-2.5 space-y-2 max-h-48 overflow-y-auto shrink-0">
          <div className="flex items-center justify-between text-[11px] text-slate-300 font-medium">
            <span>传输队列 ({transfers.length})</span>
            <button
              type="button"
              onClick={() => setTransfers((prev) => prev.filter((t) => t.status === 'active'))}
              className="text-[10px] text-slate-400 hover:text-slate-200"
            >
              清理已完成
            </button>
          </div>
          <div className="space-y-1.5">
            {transfers.map((tr) => {
              const pct =
                tr.status === 'done'
                  ? 100
                  : tr.totalBytes > 0
                  ? Math.min(100, Math.round((tr.doneBytes / tr.totalBytes) * 100))
                  : 0;
              return (
                <div
                  key={tr.reqId}
                  className="rounded-lg border border-slate-800 bg-slate-950/80 px-2.5 py-2 space-y-1"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      {tr.direction === 'upload' ? (
                        <ArrowUpFromLine className="w-3 h-3 text-foreground/90 shrink-0" />
                      ) : (
                        <ArrowDownToLine className="w-3 h-3 text-emerald-400 shrink-0" />
                      )}
                      <span className="text-[11px] text-slate-200 truncate" title={tr.name}>
                        {tr.name}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0 font-mono text-[10px]">
                      {tr.status === 'active' && (
                        <>
                          <span className="text-foreground/90">{tr.speedMBps.toFixed(2)} MB/s</span>
                          <span className="text-slate-400">{pct}%</span>
                        </>
                      )}
                      {tr.status === 'done' && (
                        <span className="inline-flex items-center gap-0.5 text-emerald-400">
                          <Check className="w-3 h-3" /> 完成
                        </span>
                      )}
                      {tr.status === 'error' && (
                        <span className="text-rose-400 truncate max-w-[120px]" title={tr.error}>
                          失败
                        </span>
                      )}
                      {tr.status !== 'active' && (
                        <button
                          type="button"
                          onClick={() => removeTransfer(tr.reqId)}
                          className="text-slate-500 hover:text-slate-200"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="w-full h-1.5 rounded-full bg-slate-800 overflow-hidden">
                    <div
                      style={{ width: `${pct}%` }}
                      className={`h-full rounded-full transition-all duration-150 ${
                        tr.status === 'error'
                          ? 'bg-rose-500'
                          : tr.status === 'done'
                          ? 'bg-emerald-500'
                          : tr.direction === 'upload'
                          ? 'bg-primary'
                          : 'bg-emerald-400'
                      }`}
                    />
                  </div>
                  {tr.status === 'error' && tr.error ? (
                    <div className="text-[10px] text-rose-300 truncate">{tr.error}</div>
                  ) : (
                    <div className="flex items-center justify-between text-[10px] text-slate-500 font-mono">
                      <span>
                        {formatSize(tr.doneBytes)} / {formatSize(tr.totalBytes)}
                      </span>
                      <span>{tr.direction === 'upload' ? '上传' : '下载'}</span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};
