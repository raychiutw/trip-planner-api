import { app } from './app';
import type { Env } from './env';
import { checkRequestStall } from './lib/request-stall-heartbeat';
import { cleanupsDueAt, runCleanup } from './lib/cleanup-cron';

export default {
  fetch: app.fetch,
  // Cron Trigger（wrangler.toml 的 [env.production.triggers]）：只有一個 */10。
  // 每個 tick 都跑外部心跳（Telegram 未設定時靜默），整點再依 scheduledTime 跑清理（見 cleanup-cron.ts）。
  scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(checkRequestStall(env).catch((err) => console.error('[stall-heartbeat] failed', err instanceof Error ? err.message : String(err))));
    for (const task of cleanupsDueAt(event.scheduledTime)) {
      ctx.waitUntil(runCleanup(env, task));
    }
  },
};
