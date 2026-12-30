import { Env, SyncJobRow } from './types';
import { ensureSchema } from './schema';
import { executeSync } from './routes/sync';
import { runAlertSweep } from './routes/alerts';

const SCHEDULE_INTERVAL_MS: Record<string, number> = {
  '15m': 15 * 60_000,
  '30m': 30 * 60_000,
  '1h': 60 * 60_000,
  '6h': 6 * 60 * 60_000,
  '12h': 12 * 60 * 60_000,
  daily: 24 * 60 * 60_000,
};

const MAX_SYNC_JOBS_PER_TICK = 5;

export async function handleScheduledCron(
  _event: ScheduledEvent,
  env: Env,
  _ctx: ExecutionContext
): Promise<void> {
  await ensureSchema(env.DB);
  const origin = 'https://remote.' + (env.ROOT_DOMAIN || 'b1uegrey.xyz');
  const now = Date.now();

  // 1. Execute due scheduled folder sync jobs (sequentially, bounded per tick)
  try {
    const jobsRes = await env.DB.prepare(
      `SELECT * FROM sync_jobs WHERE enabled = 1 AND schedule != 'manual' ORDER BY last_run_at ASC`
    ).all<SyncJobRow>();

    let executed = 0;
    for (const job of jobsRes.results || []) {
      if (executed >= MAX_SYNC_JOBS_PER_TICK) break;
      const intervalMs = SCHEDULE_INTERVAL_MS[job.schedule];
      if (!intervalMs) continue;
      // 30s grace window so 5-minute cron jitter doesn't delay exact intervals
      if (job.last_run_at > 0 && now - job.last_run_at < intervalMs - 30_000) {
        continue;
      }
      executed++;
      try {
        await executeSync(env, origin, job.user_id, { job_id: job.id }, 'cron');
      } catch {}
    }
  } catch {}

  // 2. Run fleet health monitoring & alert sweep
  try {
    await runAlertSweep(env, origin);
  } catch {}
}
