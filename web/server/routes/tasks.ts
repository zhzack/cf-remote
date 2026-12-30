import { Hono } from 'hono';
import { Env, UserSession, FleetTaskRow, FleetTaskResultRow } from '../types';
import { requireAuth } from '../auth';
import { randomHex } from '../crypto';
import { getActiveRelayConfig } from '../relayResolver';

export const tasksRouter = new Hono<{ Bindings: Env; Variables: { user: UserSession; token: string } }>();

function parseJsonArray<T>(raw: string | null | undefined): T[] {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

interface ExecResultItem {
  id: string;
  task_id: string;
  device_id: string;
  device_name: string;
  ok: boolean;
  exit_code: number;
  stdout: string;
  stderr: string;
  error: string;
  duration_ms: number;
  created_at: number;
}

// 1. Run parallel command across multiple owned devices
tasksRouter.post('/run', requireAuth, async (c) => {
  const user = c.get('user');
  const origin = new URL(c.req.url).origin;
  const body = await c.req.json().catch(() => null);
  const cmd = body && typeof body.cmd === 'string' ? body.cmd.trim() : '';
  if (!cmd) {
    return c.json({ ok: false, error: '请填写要执行的命令 cmd' }, 400);
  }

  const rawDeviceIds: string[] = Array.isArray(body?.device_ids)
    ? Array.from(new Set(body.device_ids.map((s: any) => String(s).trim()).filter(Boolean)))
    : [];
  if (rawDeviceIds.length === 0) {
    return c.json({ ok: false, error: '请至少选择一台目标设备' }, 400);
  }
  if (rawDeviceIds.length > 50) {
    return c.json({ ok: false, error: '单次批量任务最多支持 50 台设备' }, 400);
  }

  // Verify user owns ALL target devices
  const ownedRes = await c.env.DB.prepare('SELECT id, name FROM devices WHERE user_id = ?')
    .bind(user.id)
    .all<{ id: string; name: string }>();
  const ownedMap = new Map<string, string>();
  for (const r of ownedRes.results || []) ownedMap.set(r.id, r.name);

  const missingIds = rawDeviceIds.filter((id) => !ownedMap.has(id));
  if (missingIds.length > 0) {
    return c.json({ ok: false, error: `存在无权操作或不存在的设备: ${missingIds.join(', ')}` }, 403);
  }

  const active = await getActiveRelayConfig(c.env, origin);
  if (active.isFallbackDO) {
    return c.json({ ok: false, error: '当前处于无 ECS 应急模式，暂不支持批量命令下发' }, 503);
  }

  const shell = typeof body.shell === 'string' ? body.shell.trim() : '';
  const cwd = typeof body.cwd === 'string' ? body.cwd.trim() : '';
  const timeoutSec = Math.min(120, Math.max(1, parseInt(String(body.timeout_sec ?? 30), 10) || 30));
  const taskName = String(body.name || cmd.split('\n')[0].slice(0, 60)).trim().slice(0, 80);

  const taskId = 'tsk_' + randomHex(8);
  const startedAt = Date.now();

  const settled = await Promise.allSettled(
    rawDeviceIds.map(async (deviceId): Promise<ExecResultItem> => {
      const devName = ownedMap.get(deviceId) || deviceId;
      const devStart = Date.now();
      const resId = 'tres_' + randomHex(8);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), (timeoutSec + 10) * 1000);

      try {
        const res = await fetch(`${active.httpUrl}/internal/exec`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Relay-Secret': active.relaySecret,
          },
          body: JSON.stringify({
            device_id: deviceId,
            owner_id: user.id,
            cmd,
            shell,
            cwd,
            timeout_sec: timeoutSec,
          }),
          signal: controller.signal,
        });
        clearTimeout(timer);

        const data: any = await res.json().catch(() => ({ error: `ECS 返回异常 (${res.status})` }));
        const durationMs = typeof data.duration_ms === 'number' ? data.duration_ms : Date.now() - devStart;
        const ok = res.ok && (data.ok !== undefined ? Boolean(data.ok) : !data.error);
        const exitCode = typeof data.exit_code === 'number' ? data.exit_code : ok ? 0 : -1;

        return {
          id: resId,
          task_id: taskId,
          device_id: deviceId,
          device_name: devName,
          ok,
          exit_code: exitCode,
          stdout: String(data.stdout ?? '').slice(0, 65536),
          stderr: String(data.stderr ?? '').slice(0, 65536),
          error: !ok ? String(data.error || `执行失败 (${res.status})`).slice(0, 1000) : '',
          duration_ms: durationMs,
          created_at: Date.now(),
        };
      } catch (e: any) {
        clearTimeout(timer);
        return {
          id: resId,
          task_id: taskId,
          device_id: deviceId,
          device_name: devName,
          ok: false,
          exit_code: -1,
          stdout: '',
          stderr: '',
          error: e?.name === 'AbortError' ? `命令执行超时 (${timeoutSec}s)` : String(e?.message || '请求失败').slice(0, 1000),
          duration_ms: Date.now() - devStart,
          created_at: Date.now(),
        };
      }
    })
  );

  const results: ExecResultItem[] = settled.map((s, idx) => {
    if (s.status === 'fulfilled') return s.value;
    const deviceId = rawDeviceIds[idx];
    return {
      id: 'tres_' + randomHex(8),
      task_id: taskId,
      device_id: deviceId,
      device_name: ownedMap.get(deviceId) || deviceId,
      ok: false,
      exit_code: -1,
      stdout: '',
      stderr: '',
      error: String(s.reason?.message || s.reason || '未知错误').slice(0, 1000),
      duration_ms: Date.now() - startedAt,
      created_at: Date.now(),
    };
  });

  const totalCount = results.length;
  const okCount = results.filter((r) => r.ok).length;
  const failCount = totalCount - okCount;
  const totalDurationMs = Date.now() - startedAt;

  const stmts: D1PreparedStatement[] = [
    c.env.DB.prepare(
      `INSERT INTO fleet_tasks
       (id, user_id, name, cmd, shell, cwd, timeout_sec, device_ids_json, total_count, ok_count, fail_count, duration_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      taskId,
      user.id,
      taskName,
      cmd,
      shell,
      cwd,
      timeoutSec,
      JSON.stringify(rawDeviceIds),
      totalCount,
      okCount,
      failCount,
      totalDurationMs,
      startedAt
    ),
  ];

  for (const r of results) {
    stmts.push(
      c.env.DB.prepare(
        `INSERT INTO fleet_task_results
         (id, task_id, device_id, device_name, ok, exit_code, stdout, stderr, error_text, duration_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        r.id,
        taskId,
        r.device_id,
        r.device_name,
        r.ok ? 1 : 0,
        r.exit_code,
        r.stdout,
        r.stderr,
        r.error,
        r.duration_ms,
        r.created_at
      )
    );
  }

  const clientIp = c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || '';
  stmts.push(
    c.env.DB.prepare(
      'INSERT INTO audit_logs (id, user_id, device_id, action, mode, client_ip, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).bind('aud_' + randomHex(6), user.id, rawDeviceIds[0], 'fleet-task', `${okCount}/${totalCount}`, clientIp, Date.now())
  );

  await c.env.DB.batch(stmts);

  return c.json({
    ok: true,
    task: {
      id: taskId,
      name: taskName,
      cmd,
      shell,
      cwd,
      timeout_sec: timeoutSec,
      device_ids: rawDeviceIds,
      total_count: totalCount,
      ok_count: okCount,
      fail_count: failCount,
      duration_ms: totalDurationMs,
      created_at: startedAt,
      results,
    },
  });
});

// 2. List recent 30 fleet tasks with nested per-device results
tasksRouter.get('/', requireAuth, async (c) => {
  const user = c.get('user');
  const tasksRes = await c.env.DB.prepare(
    'SELECT * FROM fleet_tasks WHERE user_id = ? ORDER BY created_at DESC LIMIT 30'
  )
    .bind(user.id)
    .all<FleetTaskRow>();

  const taskRows = tasksRes.results || [];
  if (taskRows.length === 0) {
    return c.json({ ok: true, tasks: [] });
  }

  const taskIds = taskRows.map((t) => t.id);
  const placeholders = taskIds.map(() => '?').join(',');
  const resultsRes = await c.env.DB.prepare(
    `SELECT * FROM fleet_task_results WHERE task_id IN (${placeholders}) ORDER BY created_at ASC`
  )
    .bind(...taskIds)
    .all<FleetTaskResultRow>();

  const resultsByTask = new Map<string, ExecResultItem[]>();
  for (const r of resultsRes.results || []) {
    const list = resultsByTask.get(r.task_id) || [];
    list.push({
      id: r.id,
      task_id: r.task_id,
      device_id: r.device_id,
      device_name: r.device_name,
      ok: r.ok === 1,
      exit_code: r.exit_code,
      stdout: r.stdout,
      stderr: r.stderr,
      error: r.error_text,
      duration_ms: r.duration_ms,
      created_at: r.created_at,
    });
    resultsByTask.set(r.task_id, list);
  }

  const tasks = taskRows.map((t) => ({
    id: t.id,
    name: t.name,
    cmd: t.cmd,
    shell: t.shell,
    cwd: t.cwd,
    timeout_sec: t.timeout_sec,
    device_ids: parseJsonArray<string>(t.device_ids_json),
    total_count: t.total_count,
    ok_count: t.ok_count,
    fail_count: t.fail_count,
    duration_ms: t.duration_ms,
    created_at: t.created_at,
    results: resultsByTask.get(t.id) || [],
  }));

  return c.json({ ok: true, tasks });
});

// 3. Delete a fleet task and its results
tasksRouter.delete('/:id', requireAuth, async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const existing = await c.env.DB.prepare('SELECT id FROM fleet_tasks WHERE id = ? AND user_id = ?')
    .bind(id, user.id)
    .first();
  if (!existing) return c.json({ error: '任务记录不存在或无权操作' }, 404);

  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM fleet_task_results WHERE task_id = ?').bind(id),
    c.env.DB.prepare('DELETE FROM fleet_tasks WHERE id = ? AND user_id = ?').bind(id, user.id),
  ]);
  return c.json({ ok: true });
});
