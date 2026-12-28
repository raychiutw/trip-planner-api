/**
 * /api/trips/:id/shares — owner/co-editor share-link management (v2.39.0).
 *   GET  → list this trip's share links (NO token / token_hash ever returned).
 *   POST → create a new share link; returns the raw token ONCE (only chance to copy).
 *
 * Auth: requireAuth + requireTripRoleWrite(tripId, 'trips:manage') — re-checked LIVE on every call
 * (never trusts created_by as a standing grant). 非委派憑證等同 requireTripWrite；委派憑證（ADR-0014）
 * 要 trips:manage（分享連結會把行程內容公開出去，屬管理，不是一般寫入）＋擁有者或成員。
 * 建立／修改／刪除寫 audit_log（不記 token 與 token_hash）。 PR2 adds PATCH section/expiry edits;
 * revoke/delete live in shares/[shareId].ts.
 */
import { requireAuth, requireTripRoleWrite } from '../../../../lib/permissions';
import { logAudit, auditActor } from '../../../../lib/audit';
import { AppError } from '../../../../errors';
import { json, parseOptionalJsonBody } from '../../../../lib/utils';
import {
  generateShareToken,
  hashToken,
  parseVisibleSections,
  sanitizeVisibleSections,
  validateExpiresAt,
  DEFAULT_SHARE_SECTIONS,
} from '../../../../lib/share';
import type { Env } from '../../../../env';

export const onRequestGet: PagesFunction<Env> = async (context) => {
  const { id } = context.params as { id: string };
  const db = context.env.DB;
  // Intentional: listing/managing share links is a WRITE-tier capability — a viewer
  // collaborator (read-only) cannot see or manage links. Do NOT relax to hasPermission.
  await requireTripRoleWrite(db, requireAuth(context), id, 'trips:manage');

  // Includes revoked-but-not-deleted rows so retained view_count analytics stay reachable.
  const { results } = await db
    .prepare(
      `SELECT id, label, visible_sections, expires_at, view_count, anonymous, created_by, created_at, revoked_at
       FROM trip_shares WHERE trip_id = ? ORDER BY created_at DESC, id DESC`,
    )
    .bind(id)
    .all();
  const shares = (results ?? []).map((r) => {
    const row = r as Record<string, unknown> & { visible_sections: string | null };
    return { ...row, visible_sections: parseVisibleSections(row.visible_sections) };
  });
  return json({ shares });
};

export const onRequestPost: PagesFunction<Env> = async (context) => {
  const { id } = context.params as { id: string };
  const db = context.env.DB;
  const auth = requireAuth(context);
  await requireTripRoleWrite(db, auth, id, 'trips:manage');

  const body = await parseOptionalJsonBody<Record<string, unknown>>(context.request);
  const visible = sanitizeVisibleSections(
    Array.isArray(body.visibleSections) ? body.visibleSections : DEFAULT_SHARE_SECTIONS,
  );
  const label = typeof body.label === 'string' ? body.label.trim().slice(0, 80) : '';
  const expiresAt = validateExpiresAt(body.expiresAt);
  const anonymous = body.anonymous === true ? 1 : 0;

  // INSERT with UNIQUE(token_hash) collision retry (astronomically rare; defensive).
  for (let attempt = 0; ; attempt++) {
    const token = generateShareToken();
    const tokenHash = await hashToken(token);
    try {
      const row = await db
        .prepare(
          `INSERT INTO trip_shares (trip_id, token_hash, label, visible_sections, expires_at, anonymous, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        )
        .bind(id, tokenHash, label, JSON.stringify(visible), expiresAt, anonymous, auth.userId ?? '')
        .first<{ id: number }>();
      if (!row?.id) throw new AppError('SYS_DB_ERROR', '建立分享連結失敗');
      await logAudit(db, {
        tripId: id,
        tableName: 'trip_shares',
        recordId: row.id,
        action: 'insert',
        changedBy: auditActor(auth),
        diffJson: JSON.stringify({ label, visibleSections: visible, expiresAt, anonymous }),
      });
      // raw token returned ONCE — only the hash is persisted.
      return json({
        id: row.id,
        token,
        url: `/s/${token}`,
        label,
        visibleSections: visible,
        expiresAt,
        anonymous,
      });
    } catch (e) {
      // Only the astronomically-rare UNIQUE(token_hash) collision is retriable;
      // any other failure (FK gone, transient D1) must surface, not silently retry.
      if (attempt >= 2 || !/UNIQUE/i.test(String(e))) throw e;
    }
  }
};
