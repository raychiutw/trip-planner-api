import { app } from './app';
import type { Env } from './env';
import { cleanupsDueAt, runCleanup } from './lib/cleanup-cron';

export default {
  fetch: app.fetch,
  // Cron Trigger（wrangler.toml 的 [env.production.triggers]）：只有一個 */10。
  // 整點依 scheduledTime 跑清理（見 cleanup-cron.ts）。
  scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext) {
    for (const task of cleanupsDueAt(event.scheduledTime)) {
      ctx.waitUntil(runCleanup(env, task));
    }
  },
};
