/**
 * GET／POST /api/account/access-tokens — 存取權杖的列出與建立（ADR-0014、#1768）。
 *
 * 只有第一方 session 能操作（requireAccountUser）：存取權杖、MCP OAuth token、第三方 OAuth token、
 * 受限 token 都不能管理存取權杖（存取權杖打 /api/* 本來就會在 bearerAuth 被拒）。
 * 明文只在建立的回應出現一次；建立寫 auth_audit_log。
 */
import { AppError } from '../../../errors';
import { requireAccountUser } from '../../../lib/account-user';
import {
  ACCESS_TOKEN_DEFAULT_DAYS,
  DEFAULT_ACCESS_SCOPES,
  accessTokenClientId,
  createAccessToken,
  listAccessTokens,
} from '../../../lib/access-token';
import { recordAuthEvent } from '../../../lib/auth-audit';
import { parseJsonBody, rawJson } from '../../../lib/utils';
import { Account_AccessTokenCreateBody } from '../../../schemas/account';
import type { TripRange } from '../../../types';
import type { Env } from '../../../env';

export const onRequestGet: PagesFunction<Env> = async (context) => {
  const { uid } = await requireAccountUser(context);
  return rawJson({ accessTokens: await listAccessTokens(context.env.DB, uid) });
};

export const onRequestPost: PagesFunction<Env> = async (context) => {
  const { uid } = await requireAccountUser(context);
  const parsed = Account_AccessTokenCreateBody.safeParse(await parseJsonBody(context.request));
  if (!parsed.success) {
    const paths = [...new Set(parsed.error.issues.map((i) => i.path.join('.') || '(body)'))];
    throw new AppError('DATA_VALIDATION', `欄位不正確：${paths.join(', ')}`);
  }
  const body = parsed.data;
  const tripRange: TripRange = body.tripRange ?? { kind: 'all' };

  // 指定行程：建立當下必須都是自己所屬的行程（之後被移出就自動碰不到，由權限 chokepoint 即時判定）
  if (tripRange.kind === 'selected') {
    const ids = [...new Set(tripRange.tripIds)];
    const row = await context.env.DB
      .prepare('SELECT COUNT(DISTINCT trip_id) AS n FROM trip_permissions WHERE user_id = ? AND trip_id IN (SELECT value FROM json_each(?))')
      .bind(uid, JSON.stringify(ids))
      .first<{ n: number }>();
    if ((row?.n ?? 0) !== ids.length) throw new AppError('DATA_VALIDATION', '欄位不正確：tripRange.tripIds');
  }

  const created = await createAccessToken(context.env.DB, {
    userId: uid,
    name: body.name,
    scopes: body.scopes ?? DEFAULT_ACCESS_SCOPES,
    tripRange: tripRange.kind === 'selected' ? { kind: 'selected', tripIds: [...new Set(tripRange.tripIds)] } : tripRange,
    expiresInDays: body.expiresInDays ?? ACCESS_TOKEN_DEFAULT_DAYS,
  });
  if (!created) throw new AppError('ACCESS_TOKEN_LIMIT_REACHED');

  await recordAuthEvent(context.env.DB, context.request, {
    eventType: 'access_token_create',
    outcome: 'success',
    userId: uid,
    clientId: accessTokenClientId(created.accessToken.id),
    metadata: { accessTokenId: created.accessToken.id, scopes: created.accessToken.scopes, tripRange: created.accessToken.tripRange, expiresAt: created.accessToken.expiresAt },
  }, context.env);

  return rawJson(created, 201);
};
