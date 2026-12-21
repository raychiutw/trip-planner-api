
import { AppError } from '../../../../errors';
import { requireAuth, requireTripWrite } from '../../../../lib/permissions';
import { json } from '../../../../lib/utils';
import type { Env } from '../../../../env';

// GET /api/trips/:id/audit
// Query params: limit (default 20)。request_id 已於 #1866 移除，帶了回 400（不默默忽略，免得呼叫端以為篩選生效）。
// Auth: per-trip owner/member（requireTripWrite；Phase 3 移除全域 admin）
export const onRequestGet: PagesFunction<Env> = async (context) => {
  const auth = requireAuth(context);
  const { id } = context.params as { id: string };
  const db = context.env.DB;
  // Phase 1（移除全域 admin / D4）：audit 歷史改 per-trip owner gate（owner/member 可看自己 trip）。
  await requireTripWrite(db, auth, id);

  const url = new URL(context.request.url);
  const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit') || '20'), 100));
  if (url.searchParams.has('request_id')) {
    throw new AppError('DATA_VALIDATION', 'request_id 參數已移除');
  }

  const { results } = await db
    .prepare('SELECT * FROM audit_log WHERE trip_id = ? ORDER BY created_at DESC LIMIT ?')
    .bind(id, limit)
    .all();
  return json(results);
};
