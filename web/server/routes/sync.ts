import { Hono } from 'hono';
import { Env, UserSession, DeviceRow, SyncJobRow, SyncRunRow } from '../types';
import { requireAuth } from '../auth';
import { randomHex } from '../crypto';
import { getActiveRelayConfig } from '../relayResolver';
import { callAgentRPC, signSyncRelayToken } from '../relayRpc';
import { fetchOnlineMap, RelayOnlineEntry } from './devices';

export const syncRouter = new Hono<{ Bindings: Env; Variables: { user: UserSession; token: string } }>();

const VALID_MODES = new Set(['one_way', 'two_way']);
const VALID_SCHEDULES = new Set(['manual', '15m', '30m', '1h', '6h', '12h', 'daily']);

export interface ManifestEntry {
  rel: string;
  size: number;
  mtime: number;
  is_dir: boolean;
  hash?: string;
}

export interface SyncDiffItem {
  rel: string;
  status: 'only_src' | 'only_dst' | 'src_newer' | 'dst_newer' | 'conflict';
  src_size?: number;
  dst_size?: number;
  src_mtime?: number;
  dst_mtime?: number;
  is_dir: boolean;
}

export interface SyncDiffResult {
  src_root: string;
  dst_root: string;
  src_count: number;
  dst_count: number;
  same_count: number;
  items: SyncDiffItem[];
}

export interface SyncFileOp {
  rel: string;
  action: 'copy' | 'delete';
  dir?: 'src_to_dst' | 'dst_to_src';
  is_dir?: boolean;
}

export interface ExecuteSyncOptions {
  job_id?: string;
  src_device_id?: string;
  src_path?: string;
  dst_device_id?: string;
  dst_path?: string;
  direction?: 'src_to_dst' | 'dst_to_src' | 'two_way';
  files?: SyncFileOp[];
  excludes?: string[];
  backup_trash?: boolean;
  delete_extra?: boolean;
  client_ip?: string;
}

function parseJsonArray<T>(raw: string | null | undefined): T[] {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function normalizeRelPath(p: string): string {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
}

function toEpochMs(ts: number | undefined): number {
  if (!ts || !Number.isFinite(ts)) return 0;
  return ts > 1e12 ? ts : ts * 1000;
}

function normalizeManifestEntries(raw: any): { root: string; entries: ManifestEntry[] } {
  const root = String(raw?.root || raw?.path || '');
  const list: any[] = Array.isArray(raw?.entries)
    ? raw.entries
    : Array.isArray(raw?.files)
    ? raw.files
    : [];
  const entries: ManifestEntry[] = [];
  for (const item of list) {
    const rel = normalizeRelPath(item?.rel ?? item?.path ?? '');
    if (!rel) continue;
    entries.push({
      rel,
      size: Number(item?.size || 0),
      mtime: Number(item?.mtime ?? item?.mod_time ?? 0),
      is_dir: Boolean(item?.is_dir),
      hash: typeof item?.hash === 'string' && item.hash ? item.hash : undefined,
    });
  }
  return { root, entries };
}

export function computeSyncDiff(
  srcRaw: { root: string; entries: ManifestEntry[] },
  dstRaw: { root: string; entries: ManifestEntry[] }
): SyncDiffResult {
  const srcMap = new Map<string, ManifestEntry>();
  const dstMap = new Map<string, ManifestEntry>();
  for (const e of srcRaw.entries) srcMap.set(e.rel, e);
  for (const e of dstRaw.entries) dstMap.set(e.rel, e);

  const allKeys = new Set<string>([...srcMap.keys(), ...dstMap.keys()]);
  const items: SyncDiffItem[] = [];
  let sameCount = 0;

  for (const rel of allKeys) {
    const s = srcMap.get(rel);
    const d = dstMap.get(rel);
    if (s && !d) {
      items.push({
        rel,
        status: 'only_src',
        src_size: s.size,
        src_mtime: s.mtime,
        is_dir: s.is_dir,
      });
    } else if (!s && d) {
      items.push({
        rel,
        status: 'only_dst',
        dst_size: d.size,
        dst_mtime: d.mtime,
        is_dir: d.is_dir,
      });
    } else if (s && d) {
      if (s.is_dir && d.is_dir) {
        sameCount++;
        continue;
      }
      if (s.is_dir !== d.is_dir) {
        items.push({
          rel,
          status: 'conflict',
          src_size: s.size,
          dst_size: d.size,
          src_mtime: s.mtime,
          dst_mtime: d.mtime,
          is_dir: s.is_dir || d.is_dir,
        });
        continue;
      }

      const sMs = toEpochMs(s.mtime);
      const dMs = toEpochMs(d.mtime);
      const mtimeDiff = sMs - dMs;

      if (s.hash && d.hash) {
        if (s.hash === d.hash) {
          sameCount++;
          continue;
        }
        const status = mtimeDiff > 2000 ? 'src_newer' : mtimeDiff < -2000 ? 'dst_newer' : 'conflict';
        items.push({
          rel,
          status,
          src_size: s.size,
          dst_size: d.size,
          src_mtime: s.mtime,
          dst_mtime: d.mtime,
          is_dir: false,
        });
        continue;
      }

      if (s.size === d.size && Math.abs(mtimeDiff) <= 2000) {
        sameCount++;
        continue;
      }

      const status = mtimeDiff > 2000 ? 'src_newer' : mtimeDiff < -2000 ? 'dst_newer' : 'conflict';
      items.push({
        rel,
        status,
        src_size: s.size,
        dst_size: d.size,
        src_mtime: s.mtime,
        dst_mtime: d.mtime,
        is_dir: false,
      });
    }
  }

  items.sort((a, b) => a.rel.localeCompare(b.rel));
  return {
    src_root: srcRaw.root,
    dst_root: dstRaw.root,
    src_count: srcRaw.entries.length,
    dst_count: dstRaw.entries.length,
    same_count: sameCount,
    items,
  };
}

function buildPeerLanUrls(row: DeviceRow, live?: RelayOnlineEntry): string[] {
  const lanPort = live?.sysinfo?.lan_port || row.lan_port || 0;
  if (!lanPort || lanPort <= 0) return [];
  const ips = new Set<string>();
  const liveIps = live?.sysinfo?.lan_ips || [];
  for (const ip of liveIps) {
    if (ip && !ip.startsWith('127.') && ip !== '::1') ips.add(ip.trim());
  }
  const savedIps = parseJsonArray<string>(row.lan_ips_json);
  for (const ip of savedIps) {
    if (ip && !ip.startsWith('127.') && ip !== '::1') ips.add(ip.trim());
  }
  const localIp = (live?.sysinfo?.ip_local || row.ip_local || '').trim();
  if (localIp && !localIp.startsWith('127.') && localIp !== '::1') {
    ips.add(localIp);
  }
  const urls: string[] = [];
  for (const ip of ips) {
    const host = ip.includes(':') && !ip.startsWith('[') ? `[${ip}]` : ip;
    urls.push(`http://${host}:${lanPort}`);
  }
  return urls;
}

function formatJob(row: SyncJobRow & { src_device_name?: string; dst_device_name?: string }) {
  return {
    id: row.id,
    name: row.name,
    src_device_id: row.src_device_id,
    src_device_name: row.src_device_name || '',
    src_path: row.src_path,
    dst_device_id: row.dst_device_id,
    dst_device_name: row.dst_device_name || '',
    dst_path: row.dst_path,
    mode: row.mode,
    excludes: parseJsonArray<string>(row.excludes_json),
    schedule: row.schedule,
    backup_trash: row.backup_trash === 1,
    delete_extra: row.delete_extra === 1,
    enabled: row.enabled === 1,
    last_run_at: row.last_run_at || 0,
    last_status: row.last_status || '',
    last_summary: row.last_summary || '',
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/**
 * Reusable folder sync execution engine (used by both POST /api/sync/run and Cron scheduler).
 */
export async function executeSync(
  env: Env,
  origin: string,
  userId: string,
  opts: ExecuteSyncOptions,
  trigger: 'manual' | 'cron' | 'api' = 'manual'
) {
  const startedAt = Date.now();
  let jobRow: SyncJobRow | null = null;

  if (opts.job_id) {
    jobRow = await env.DB.prepare('SELECT * FROM sync_jobs WHERE id = ? AND user_id = ?')
      .bind(opts.job_id, userId)
      .first<SyncJobRow>();
    if (!jobRow) {
      return { ok: false, statusCode: 404, error: '同步任务不存在或无权限' };
    }
  }

  const srcDeviceId = String(opts.src_device_id || jobRow?.src_device_id || '').trim();
  const srcPath = String(opts.src_path || jobRow?.src_path || '').trim();
  const dstDeviceId = String(opts.dst_device_id || jobRow?.dst_device_id || '').trim();
  const dstPath = String(opts.dst_path || jobRow?.dst_path || '').trim();
  const direction: 'src_to_dst' | 'dst_to_src' | 'two_way' =
    opts.direction || (jobRow?.mode === 'two_way' ? 'two_way' : 'src_to_dst');
  const excludes: string[] = Array.isArray(opts.excludes)
    ? opts.excludes.map(String).filter(Boolean)
    : jobRow
    ? parseJsonArray<string>(jobRow.excludes_json)
    : [];
  const backupTrash =
    opts.backup_trash !== undefined ? Boolean(opts.backup_trash) : jobRow ? jobRow.backup_trash === 1 : true;
  const deleteExtra =
    opts.delete_extra !== undefined ? Boolean(opts.delete_extra) : jobRow ? jobRow.delete_extra === 1 : false;

  if (!srcDeviceId || !srcPath || !dstDeviceId || !dstPath) {
    return { ok: false, statusCode: 400, error: '缺少源/目标设备或路径参数' };
  }

  const [srcDev, dstDev, onlineRes, active] = await Promise.all([
    env.DB.prepare('SELECT * FROM devices WHERE id = ? AND user_id = ?')
      .bind(srcDeviceId, userId)
      .first<DeviceRow>(),
    env.DB.prepare('SELECT * FROM devices WHERE id = ? AND user_id = ?')
      .bind(dstDeviceId, userId)
      .first<DeviceRow>(),
    fetchOnlineMap(env, userId, origin),
    getActiveRelayConfig(env, origin),
  ]);

  if (!srcDev) return { ok: false, statusCode: 404, error: '源设备不存在或无权限' };
  if (!dstDev) return { ok: false, statusCode: 404, error: '目标设备不存在或无权限' };
  if (active.isFallbackDO) {
    return { ok: false, statusCode: 503, error: '当前处于无 ECS 应急模式，暂不支持跨设备目录同步' };
  }

  const runId = 'srun_' + randomHex(8);
  const jobId = jobRow?.id || '';

  let srcToDstOps: Array<{ rel: string; action: 'copy' | 'delete'; is_dir?: boolean }> = [];
  let dstToSrcOps: Array<{ rel: string; action: 'copy' | 'delete'; is_dir?: boolean }> = [];
  const details: any[] = [];
  const errors: string[] = [];

  try {
    const rawFiles: any[] = Array.isArray(opts.files) ? opts.files : [];
    const hasExplicitObjectOps = rawFiles.length > 0 && typeof rawFiles[0] === 'object' && rawFiles[0] !== null;
    const selectedRelFilter =
      rawFiles.length > 0 && typeof rawFiles[0] === 'string'
        ? new Set<string>(rawFiles.map((s) => normalizeRelPath(String(s))).filter(Boolean))
        : null;

    if (hasExplicitObjectOps) {
      for (const f of rawFiles) {
        const rel = normalizeRelPath(f.rel);
        if (!rel) continue;
        const action: 'copy' | 'delete' = f.action === 'delete' ? 'delete' : 'copy';
        const opDir = f.dir || (direction === 'dst_to_src' ? 'dst_to_src' : 'src_to_dst');
        if (opDir === 'dst_to_src') {
          dstToSrcOps.push({ rel, action, is_dir: Boolean(f.is_dir) });
        } else {
          srcToDstOps.push({ rel, action, is_dir: Boolean(f.is_dir) });
        }
      }
    } else {
      // Auto-compute diff via sync_manifest on both devices in parallel
      const [srcRes, dstRes] = await Promise.all([
        callAgentRPC(env, origin, srcDev.id, 'sync_manifest', { root: srcPath, path: srcPath, excludes, compute_hash: false }, 35, userId),
        callAgentRPC(env, origin, dstDev.id, 'sync_manifest', { root: dstPath, path: dstPath, excludes, compute_hash: false }, 35, userId),
      ]);

      if (!srcRes.ok) {
        throw new Error(`源设备 (${srcDev.name}) 扫描失败: ${srcRes.error || '未知错误'}`);
      }
      if (!dstRes.ok) {
        throw new Error(`目标设备 (${dstDev.name}) 扫描失败: ${dstRes.error || '未知错误'}`);
      }

      const diff = computeSyncDiff(normalizeManifestEntries(srcRes.data), normalizeManifestEntries(dstRes.data));
      for (const item of diff.items) {
        if (selectedRelFilter && !selectedRelFilter.has(item.rel)) {
          continue;
        }
        if (direction === 'src_to_dst') {
          if (item.status === 'only_src' || item.status === 'src_newer' || item.status === 'conflict') {
            srcToDstOps.push({ rel: item.rel, action: 'copy', is_dir: item.is_dir });
          } else if (deleteExtra && item.status === 'only_dst') {
            srcToDstOps.push({ rel: item.rel, action: 'delete', is_dir: item.is_dir });
          }
        } else if (direction === 'dst_to_src') {
          if (item.status === 'only_dst' || item.status === 'dst_newer' || item.status === 'conflict') {
            dstToSrcOps.push({ rel: item.rel, action: 'copy', is_dir: item.is_dir });
          } else if (deleteExtra && item.status === 'only_src') {
            dstToSrcOps.push({ rel: item.rel, action: 'delete', is_dir: item.is_dir });
          }
        } else {
          // two_way: copy newer/unique from each side, skip unresolved conflicts safely
          if (item.status === 'only_src' || item.status === 'src_newer') {
            srcToDstOps.push({ rel: item.rel, action: 'copy', is_dir: item.is_dir });
          } else if (item.status === 'only_dst' || item.status === 'dst_newer') {
            dstToSrcOps.push({ rel: item.rel, action: 'copy', is_dir: item.is_dir });
          } else if (item.status === 'conflict') {
            details.push({ rel: item.rel, action: 'skip', status: 'conflict', message: '双向冲突已跳过' });
          }
        }
      }
    }

    let filesCopied = 0;
    let filesDeleted = 0;
    let bytesTransferred = 0;
    const transports = new Set<string>();

    const runDirection = async (
      fromDev: DeviceRow,
      fromPath: string,
      toDev: DeviceRow,
      toPath: string,
      ops: Array<{ rel: string; action: 'copy' | 'delete'; is_dir?: boolean }>,
      dirLabel: string
    ) => {
      if (ops.length === 0) return;

      const syncToken = 'syn_' + randomHex(20);
      const relaySyncToken = await signSyncRelayToken(active.relaySecret, fromDev.id, toDev.id, 900);
      const peerLanUrls = buildPeerLanUrls(toDev, onlineRes.map.get(toDev.id));

      // 1. Authorize destination device via sync_grant
      const grantRes = await callAgentRPC(
        env,
        origin,
        toDev.id,
        'sync_grant',
        {
          sync_token: syncToken,
          root: toPath,
          dst_path: toPath,
          path: toPath,
          allow_write: true,
          backup_trash: backupTrash,
          peer_device_id: fromDev.id,
          ttl_sec: 900,
        },
        20,
        userId
      );
      if (!grantRes.ok) {
        throw new Error(`目标设备 (${toDev.name}) 授权失败 (${dirLabel}): ${grantRes.error || '未知错误'}`);
      }

      // 2. Execute transfer from source device via sync_exec
      const execRes = await callAgentRPC(
        env,
        origin,
        fromDev.id,
        'sync_exec',
        {
          job_id: jobId || runId,
          root: fromPath,
          src_path: fromPath,
          path: fromPath,
          dst_path: toPath,
          items: ops,
          files: ops,
          peer_device_id: toDev.id,
          peer_lan_urls: peerLanUrls,
          relay_http_url: active.httpUrl,
          sync_token: syncToken,
          relay_sync_token: relaySyncToken,
          backup_trash: backupTrash,
        },
        120,
        userId
      );

      if (!execRes.ok) {
        throw new Error(`源设备 (${fromDev.name}) 同步执行失败 (${dirLabel}): ${execRes.error || '未知错误'}`);
      }

      const d: any = execRes.data || {};
      filesCopied += Number(d.files_copied ?? d.copied ?? 0);
      filesDeleted += Number(d.files_deleted ?? d.deleted ?? 0);
      bytesTransferred += Number(d.bytes_transferred ?? d.bytes ?? 0);
      if (d.transport) transports.add(String(d.transport));
      if (Array.isArray(d.details)) {
        for (const item of d.details) {
          details.push({ ...item, dir: dirLabel });
        }
      }
      if (Array.isArray(d.errors)) {
        for (const errItem of d.errors) {
          errors.push(typeof errItem === 'string' ? errItem : JSON.stringify(errItem));
        }
      }
    };

    if (srcToDstOps.length > 0) {
      try {
        await runDirection(srcDev, srcPath, dstDev, dstPath, srcToDstOps, 'src_to_dst');
      } catch (e: any) {
        errors.push(e?.message || 'src_to_dst 失败');
      }
    }
    if (dstToSrcOps.length > 0) {
      try {
        await runDirection(dstDev, dstPath, srcDev, srcPath, dstToSrcOps, 'dst_to_src');
      } catch (e: any) {
        errors.push(e?.message || 'dst_to_src 失败');
      }
    }

    const finishedAt = Date.now();
    const durationMs = finishedAt - startedAt;
    const totalOps = srcToDstOps.length + dstToSrcOps.length;
    const transport = transports.size > 0 ? Array.from(transports).join('+') : totalOps === 0 ? 'noop' : 'relay';
    const status = errors.length === 0 ? 'ok' : filesCopied > 0 || filesDeleted > 0 ? 'partial' : 'error';
    const errorText = errors.join('; ').slice(0, 1000);
    const summary =
      status === 'ok'
        ? totalOps === 0
          ? '目录已一致，无需传输'
          : `复制 ${filesCopied} 个、删除 ${filesDeleted} 个 (${transport})`
        : `同步异常: ${errorText.slice(0, 120)}`;

    await env.DB.prepare(
      `INSERT INTO sync_runs
       (id, job_id, user_id, src_device_id, dst_device_id, src_path, dst_path, trigger, status, files_copied, files_deleted, bytes_transferred, transport, duration_ms, error_text, details_json, started_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        runId,
        jobId,
        userId,
        srcDev.id,
        dstDev.id,
        srcPath,
        dstPath,
        trigger,
        status,
        filesCopied,
        filesDeleted,
        bytesTransferred,
        transport,
        durationMs,
        errorText,
        JSON.stringify(details.slice(0, 200)),
        startedAt,
        finishedAt
      )
      .run();

    if (jobRow) {
      await env.DB.prepare(
        `UPDATE sync_jobs SET last_run_at = ?, last_status = ?, last_summary = ?, updated_at = ? WHERE id = ?`
      )
        .bind(finishedAt, status, summary, finishedAt, jobRow.id)
        .run();
    }

    try {
      await env.DB.prepare(
        'INSERT INTO audit_logs (id, user_id, device_id, action, mode, client_ip, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
        .bind('aud_' + randomHex(6), userId, srcDev.id, 'sync-run', `${direction}:${status}`, opts.client_ip || '', finishedAt)
        .run();
    } catch {}

    const runObj = {
      id: runId,
      job_id: jobId,
      job_name: jobRow?.name || '',
      src_device_id: srcDev.id,
      src_device_name: srcDev.name,
      src_path: srcPath,
      dst_device_id: dstDev.id,
      dst_device_name: dstDev.name,
      dst_path: dstPath,
      direction,
      trigger,
      status,
      copied_count: filesCopied,
      deleted_count: filesDeleted,
      files_copied: filesCopied,
      files_deleted: filesDeleted,
      bytes_transferred: bytesTransferred,
      route: transport,
      transport,
      duration_ms: durationMs,
      summary,
      error: errorText || undefined,
      started_at: startedAt,
      finished_at: finishedAt,
      created_at: startedAt,
    };

    return {
      ok: status !== 'error',
      statusCode: status === 'error' ? 502 : 200,
      run: runObj,
      run_id: runId,
      job_id: jobId,
      status,
      files_copied: filesCopied,
      files_deleted: filesDeleted,
      bytes_transferred: bytesTransferred,
      transport,
      duration_ms: durationMs,
      summary,
      error: errorText || undefined,
      details,
    };
  } catch (e: any) {
    const finishedAt = Date.now();
    const durationMs = finishedAt - startedAt;
    const errorText = String(e?.message || '同步执行失败').slice(0, 1000);

    try {
      await env.DB.prepare(
        `INSERT INTO sync_runs
         (id, job_id, user_id, src_device_id, dst_device_id, src_path, dst_path, trigger, status, files_copied, files_deleted, bytes_transferred, transport, duration_ms, error_text, details_json, started_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'error', 0, 0, 0, '', ?, ?, '[]', ?, ?)`
      )
        .bind(runId, jobId, userId, srcDev.id, dstDev.id, srcPath, dstPath, trigger, durationMs, errorText, startedAt, finishedAt)
        .run();

      if (jobRow) {
        await env.DB.prepare(
          `UPDATE sync_jobs SET last_run_at = ?, last_status = 'error', last_summary = ?, updated_at = ? WHERE id = ?`
        )
          .bind(finishedAt, errorText.slice(0, 140), finishedAt, jobRow.id)
          .run();
      }
    } catch {}

    return {
      ok: false,
      statusCode: 502,
      run_id: runId,
      job_id: jobId,
      status: 'error',
      files_copied: 0,
      files_deleted: 0,
      bytes_transferred: 0,
      transport: '',
      duration_ms: durationMs,
      error: errorText,
      details: [],
    };
  }
}

// 1. List sync jobs
syncRouter.get('/jobs', requireAuth, async (c) => {
  const user = c.get('user');
  const res = await c.env.DB.prepare(
    `SELECT j.*, ds.name as src_device_name, dd.name as dst_device_name
     FROM sync_jobs j
     LEFT JOIN devices ds ON j.src_device_id = ds.id
     LEFT JOIN devices dd ON j.dst_device_id = dd.id
     WHERE j.user_id = ?
     ORDER BY j.updated_at DESC`
  )
    .bind(user.id)
    .all<SyncJobRow & { src_device_name?: string; dst_device_name?: string }>();

  return c.json({
    ok: true,
    jobs: (res.results || []).map(formatJob),
  });
});

// 2. Create sync job
syncRouter.post('/jobs', requireAuth, async (c) => {
  const user = c.get('user');
  const body = await c.req.json().catch(() => null);
  if (!body || !body.src_device_id || !body.src_path || !body.dst_device_id || !body.dst_path) {
    return c.json({ error: '请填写源设备、源路径、目标设备与目标路径' }, 400);
  }

  const srcDeviceId = String(body.src_device_id).trim();
  const dstDeviceId = String(body.dst_device_id).trim();
  const srcPath = String(body.src_path).trim();
  const dstPath = String(body.dst_path).trim();

  const [srcDev, dstDev] = await Promise.all([
    c.env.DB.prepare('SELECT id, name FROM devices WHERE id = ? AND user_id = ?').bind(srcDeviceId, user.id).first<{ id: string; name: string }>(),
    c.env.DB.prepare('SELECT id, name FROM devices WHERE id = ? AND user_id = ?').bind(dstDeviceId, user.id).first<{ id: string; name: string }>(),
  ]);
  if (!srcDev) return c.json({ error: '源设备不存在或无权操作' }, 404);
  if (!dstDev) return c.json({ error: '目标设备不存在或无权操作' }, 404);

  const name = String(body.name || `${srcDev.name} → ${dstDev.name}`).trim().slice(0, 80);
  const mode = VALID_MODES.has(String(body.mode)) ? String(body.mode) : 'one_way';
  const schedule = VALID_SCHEDULES.has(String(body.schedule)) ? String(body.schedule) : 'manual';
  const excludes = Array.isArray(body.excludes)
    ? body.excludes.map((s: any) => String(s).trim()).filter(Boolean)
    : [];
  const backupTrash = body.backup_trash !== false ? 1 : 0;
  const deleteExtra = body.delete_extra ? 1 : 0;
  const enabled = body.enabled !== false ? 1 : 0;

  const id = 'sync_' + randomHex(6);
  const now = Date.now();
  await c.env.DB.prepare(
    `INSERT INTO sync_jobs
     (id, user_id, name, src_device_id, src_path, dst_device_id, dst_path, mode, excludes_json, schedule, backup_trash, delete_extra, enabled, last_run_at, last_status, last_summary, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '', '', ?, ?)`
  )
    .bind(
      id,
      user.id,
      name,
      srcDeviceId,
      srcPath,
      dstDeviceId,
      dstPath,
      mode,
      JSON.stringify(excludes),
      schedule,
      backupTrash,
      deleteExtra,
      enabled,
      now,
      now
    )
    .run();

  return c.json({
    ok: true,
    id,
    job: {
      id,
      name,
      src_device_id: srcDeviceId,
      src_device_name: srcDev.name,
      src_path: srcPath,
      dst_device_id: dstDeviceId,
      dst_device_name: dstDev.name,
      dst_path: dstPath,
      mode,
      excludes,
      schedule,
      backup_trash: backupTrash === 1,
      delete_extra: deleteExtra === 1,
      enabled: enabled === 1,
      last_run_at: 0,
      last_status: '',
      last_summary: '',
      created_at: now,
      updated_at: now,
    },
  });
});

// 3. Update sync job
syncRouter.patch('/jobs/:id', requireAuth, async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));

  const row = await c.env.DB.prepare('SELECT * FROM sync_jobs WHERE id = ? AND user_id = ?')
    .bind(id, user.id)
    .first<SyncJobRow>();
  if (!row) return c.json({ error: '同步任务不存在或无权操作' }, 404);

  const srcDeviceId = body.src_device_id !== undefined ? String(body.src_device_id).trim() : row.src_device_id;
  const dstDeviceId = body.dst_device_id !== undefined ? String(body.dst_device_id).trim() : row.dst_device_id;
  if (srcDeviceId !== row.src_device_id) {
    const owned = await c.env.DB.prepare('SELECT id FROM devices WHERE id = ? AND user_id = ?').bind(srcDeviceId, user.id).first();
    if (!owned) return c.json({ error: '源设备不存在或无权操作' }, 404);
  }
  if (dstDeviceId !== row.dst_device_id) {
    const owned = await c.env.DB.prepare('SELECT id FROM devices WHERE id = ? AND user_id = ?').bind(dstDeviceId, user.id).first();
    if (!owned) return c.json({ error: '目标设备不存在或无权操作' }, 404);
  }

  const name = body.name !== undefined ? String(body.name).trim().slice(0, 80) || row.name : row.name;
  const srcPath = body.src_path !== undefined ? String(body.src_path).trim() || row.src_path : row.src_path;
  const dstPath = body.dst_path !== undefined ? String(body.dst_path).trim() || row.dst_path : row.dst_path;
  const mode = body.mode !== undefined && VALID_MODES.has(String(body.mode)) ? String(body.mode) : row.mode;
  const schedule =
    body.schedule !== undefined && VALID_SCHEDULES.has(String(body.schedule)) ? String(body.schedule) : row.schedule;
  const excludesJson = Array.isArray(body.excludes)
    ? JSON.stringify(body.excludes.map((s: any) => String(s).trim()).filter(Boolean))
    : row.excludes_json;
  const backupTrash = body.backup_trash !== undefined ? (body.backup_trash ? 1 : 0) : row.backup_trash;
  const deleteExtra = body.delete_extra !== undefined ? (body.delete_extra ? 1 : 0) : row.delete_extra;
  const enabled = body.enabled !== undefined ? (body.enabled ? 1 : 0) : row.enabled;
  const now = Date.now();

  await c.env.DB.prepare(
    `UPDATE sync_jobs
     SET name = ?, src_device_id = ?, src_path = ?, dst_device_id = ?, dst_path = ?, mode = ?, excludes_json = ?, schedule = ?, backup_trash = ?, delete_extra = ?, enabled = ?, updated_at = ?
     WHERE id = ? AND user_id = ?`
  )
    .bind(
      name,
      srcDeviceId,
      srcPath,
      dstDeviceId,
      dstPath,
      mode,
      excludesJson,
      schedule,
      backupTrash,
      deleteExtra,
      enabled,
      now,
      id,
      user.id
    )
    .run();

  return c.json({ ok: true });
});

// 4. Delete sync job
syncRouter.delete('/jobs/:id', requireAuth, async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  await c.env.DB.prepare('DELETE FROM sync_jobs WHERE id = ? AND user_id = ?').bind(id, user.id).run();
  return c.json({ ok: true });
});

// 5. Recent 50 sync runs
syncRouter.get('/runs', requireAuth, async (c) => {
  const user = c.get('user');
  const jobId = c.req.query('job_id') || '';
  const query = jobId
    ? c.env.DB.prepare(
        `SELECT r.*, ds.name as src_device_name, dd.name as dst_device_name, j.name as job_name
         FROM sync_runs r
         LEFT JOIN devices ds ON r.src_device_id = ds.id
         LEFT JOIN devices dd ON r.dst_device_id = dd.id
         LEFT JOIN sync_jobs j ON r.job_id = j.id
         WHERE r.user_id = ? AND r.job_id = ?
         ORDER BY r.started_at DESC
         LIMIT 50`
      ).bind(user.id, jobId)
    : c.env.DB.prepare(
        `SELECT r.*, ds.name as src_device_name, dd.name as dst_device_name, j.name as job_name
         FROM sync_runs r
         LEFT JOIN devices ds ON r.src_device_id = ds.id
         LEFT JOIN devices dd ON r.dst_device_id = dd.id
         LEFT JOIN sync_jobs j ON r.job_id = j.id
         WHERE r.user_id = ?
         ORDER BY r.started_at DESC
         LIMIT 50`
      ).bind(user.id);

  const res = await query.all<SyncRunRow & { src_device_name?: string; dst_device_name?: string; job_name?: string }>();
  const runs = (res.results || []).map((r) => ({
    id: r.id,
    job_id: r.job_id,
    job_name: r.job_name || '',
    src_device_id: r.src_device_id,
    src_device_name: r.src_device_name || '',
    dst_device_id: r.dst_device_id,
    dst_device_name: r.dst_device_name || '',
    src_path: r.src_path,
    dst_path: r.dst_path,
    trigger: r.trigger,
    status: r.status,
    copied_count: r.files_copied,
    deleted_count: r.files_deleted,
    files_copied: r.files_copied,
    files_deleted: r.files_deleted,
    bytes_transferred: r.bytes_transferred,
    route: r.transport,
    transport: r.transport,
    duration_ms: r.duration_ms,
    error: r.error_text || undefined,
    error_text: r.error_text,
    details: parseJsonArray(r.details_json),
    started_at: r.started_at,
    finished_at: r.finished_at,
    created_at: r.started_at,
  }));

  return c.json({ ok: true, runs });
});

// 6. Compute folder diff across two devices in parallel
syncRouter.post('/diff', requireAuth, async (c) => {
  const user = c.get('user');
  const origin = new URL(c.req.url).origin;
  const body = await c.req.json().catch(() => null);
  if (!body || !body.src_device_id || !body.src_path || !body.dst_device_id || !body.dst_path) {
    return c.json({ error: '请提供 src_device_id, src_path, dst_device_id, dst_path' }, 400);
  }

  const srcDeviceId = String(body.src_device_id).trim();
  const dstDeviceId = String(body.dst_device_id).trim();
  const srcPath = String(body.src_path).trim();
  const dstPath = String(body.dst_path).trim();
  const excludes = Array.isArray(body.excludes)
    ? body.excludes.map((s: any) => String(s).trim()).filter(Boolean)
    : [];
  const computeHash = Boolean(body.compute_hash ?? body.use_sha256 ?? body.hash);

  const [srcDev, dstDev] = await Promise.all([
    c.env.DB.prepare('SELECT id, name FROM devices WHERE id = ? AND user_id = ?')
      .bind(srcDeviceId, user.id)
      .first<{ id: string; name: string }>(),
    c.env.DB.prepare('SELECT id, name FROM devices WHERE id = ? AND user_id = ?')
      .bind(dstDeviceId, user.id)
      .first<{ id: string; name: string }>(),
  ]);
  if (!srcDev) return c.json({ error: '源设备不存在或无权操作' }, 404);
  if (!dstDev) return c.json({ error: '目标设备不存在或无权操作' }, 404);

  const [srcRes, dstRes] = await Promise.all([
    callAgentRPC(
      c.env,
      origin,
      srcDev.id,
      'sync_manifest',
      { root: srcPath, path: srcPath, excludes, compute_hash: computeHash },
      35,
      user.id
    ),
    callAgentRPC(
      c.env,
      origin,
      dstDev.id,
      'sync_manifest',
      { root: dstPath, path: dstPath, excludes, compute_hash: computeHash },
      35,
      user.id
    ),
  ]);

  if (!srcRes.ok) {
    return c.json({ ok: false, error: `源设备 (${srcDev.name}) 扫描失败: ${srcRes.error || '未知错误'}` }, 502);
  }
  if (!dstRes.ok) {
    return c.json({ ok: false, error: `目标设备 (${dstDev.name}) 扫描失败: ${dstRes.error || '未知错误'}` }, 502);
  }

  const diff = computeSyncDiff(normalizeManifestEntries(srcRes.data), normalizeManifestEntries(dstRes.data));
  return c.json({
    ok: true,
    ...diff,
  });
});

// 7. Execute a sync job or ad-hoc sync run
syncRouter.post('/run', requireAuth, async (c) => {
  const user = c.get('user');
  const origin = new URL(c.req.url).origin;
  const body = await c.req.json().catch(() => null);
  if (!body) return c.json({ error: '请求体无效' }, 400);

  const clientIp = c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || '';
  const result = await executeSync(
    c.env,
    origin,
    user.id,
    {
      job_id: body.job_id ? String(body.job_id).trim() : undefined,
      src_device_id: body.src_device_id ? String(body.src_device_id).trim() : undefined,
      src_path: body.src_path ? String(body.src_path).trim() : undefined,
      dst_device_id: body.dst_device_id ? String(body.dst_device_id).trim() : undefined,
      dst_path: body.dst_path ? String(body.dst_path).trim() : undefined,
      direction: body.direction,
      files: Array.isArray(body.files) ? body.files : undefined,
      excludes: Array.isArray(body.excludes) ? body.excludes : undefined,
      backup_trash: body.backup_trash,
      delete_extra: body.delete_extra,
      client_ip: clientIp,
    },
    'manual'
  );

  const { statusCode, ...payload } = result;
  return c.json(payload, (statusCode || 200) as any);
});
