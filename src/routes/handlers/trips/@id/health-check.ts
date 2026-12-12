/**
 * GET /api/trips/:id/health-check  — 取最新健檢報告（per-trip latest）
 * PUT /api/trips/:id/health-check  — 寫入健檢報告（Bot 透過公開 MCP 的 saveHealthReport）
 */

import { hasPermission, requireAuth, requireTripRoleWrite, TRIP_WRITE_SCOPE } from '../../../../lib/permissions';
import { botSourceFromAuth } from '../../../../lib/bot-source';
import { parseHealthFindings } from '../../../../lib/health-report';
import { AppError } from '../../../../errors';
import { json, parseJsonBody } from '../../../../lib/utils';
import { alertAdminTelegram } from '../../../../lib/alert';
import type { Env } from '../../../../env';

// GET — 取最新 report
export const onRequestGet: PagesFunction<Env> = async (context) => {
  const { env, params } = context;
  const auth = requireAuth(context);
  const tripId = params.id as string;

  if (!(await hasPermission(env.DB, auth, tripId))) {
    throw new AppError('PERM_DENIED');
  }

  const row = await env.DB
    .prepare('SELECT * FROM trip_health_reports WHERE trip_id = ?')
    .bind(tripId)
    .first();

  if (!row) {
    return json({ report: null });
  }

  // 解析 findings_json（DB 是字串）。失敗回空 array 而不爆，避免 stale row
  // 卡住整個頁面。但要 surface 壞 row — 之前 v2.33.124 之前 silent fail 完全
  // 沒人知道（user 看不到健檢結果但無 log）。
  let findings: unknown[] = [];
  const rawFindings = (row as Record<string, unknown>).findings_json;
  if (typeof rawFindings === 'string' && rawFindings.trim()) {
    try {
      const parsed = JSON.parse(rawFindings);
      if (Array.isArray(parsed)) findings = parsed;
    } catch (err) {
      // findings 壞掉視為 0 項，但 alert 一次 admin 知道 DB 有壞 row
      const reportRequestId = (row as Record<string, unknown>).request_id;
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[health-check GET] findings_json JSON.parse failed', {
        tripId,
        reportRequestId,
        error: msg,
        rawPreview: rawFindings.slice(0, 120),
      });
      void alertAdminTelegram(
        context.env,
        `🚨 AI 健檢 findings_json 壞 row\n` +
          `trip=${tripId} request=${reportRequestId}\n` +
          `parse 失敗 (${msg}) → 回空 array；\n` +
          `rawFindings 前 120 字：${rawFindings.slice(0, 120)}`,
      );
    }
  }

  return json({
    report: {
      tripId: row.trip_id,
      userId: row.user_id,
      status: row.status,
      requestId: row.request_id,
      findings,
      errorMessage: row.error_message,
      createdAt: row.created_at,
      completedAt: row.completed_at,
      sourceBotName: row.source_bot_name ?? null,
      generatedAt: row.status === 'completed' ? row.completed_at : null,
    },
  });
};

export const onRequestPut: PagesFunction<Env> = async (context) => {
  const { env, params, request } = context;
  const auth = requireAuth(context);
  const tripId = params.id as string;

  if (!auth.delegated) throw new AppError('PERM_DENIED');
  await requireTripRoleWrite(env.DB, auth, tripId, TRIP_WRITE_SCOPE);

  const body = await parseJsonBody<{ findings?: unknown }>(request);
  const parsed = parseHealthFindings(body?.findings);
  if (!parsed.ok) throw new AppError('DATA_VALIDATION', parsed.error);

  const source = botSourceFromAuth(auth);
  const row = await env.DB
    .prepare(
      `INSERT INTO trip_health_reports
         (trip_id, user_id, status, request_id, findings_json, error_message, created_at, completed_at, source_bot_name, source_credential_id)
       VALUES (?, ?, 'completed', NULL, ?, NULL, datetime('now'), datetime('now'), ?, ?)
       ON CONFLICT(trip_id) DO UPDATE SET
         user_id = excluded.user_id,
         status = 'completed',
         request_id = NULL,
         findings_json = excluded.findings_json,
         error_message = NULL,
         created_at = excluded.created_at,
         completed_at = excluded.completed_at,
         source_bot_name = excluded.source_bot_name,
         source_credential_id = excluded.source_credential_id
       RETURNING created_at, completed_at`,
    )
    .bind(tripId, auth.userId, JSON.stringify(parsed.findings), source?.name ?? null, source?.credentialId ?? null)
    .first<{ created_at: string; completed_at: string }>();

  return json({
    report: {
      tripId,
      userId: auth.userId,
      status: 'completed',
      requestId: null,
      findings: parsed.findings,
      errorMessage: null,
      createdAt: row?.created_at ?? null,
      completedAt: row?.completed_at ?? null,
      sourceBotName: source?.name ?? null,
      generatedAt: row?.completed_at ?? null,
    },
  });
};
