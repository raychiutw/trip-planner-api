/**
 * DELETE /api/account/access-tokens/:id — 撤銷存取權杖（ADR-0014、#1768）。
 *
 * 只有第一方 session 能操作；只能撤銷自己的。不存在、不是自己的、已撤銷一律 404（不洩漏存在與否）。
 * 撤銷立即生效（下一個 /mcp 請求就 401），寫 auth_audit_log。
 */
import { AppError } from '../../../../errors';
import { requireAccountUser } from '../../../../lib/account-user';
import { accessTokenClientId, revokeAccessToken } from '../../../../lib/access-token';
import { recordAuthEvent } from '../../../../lib/auth-audit';
import { rawJson } from '../../../../lib/utils';
import type { Env } from '../../../../env';

export const onRequestDelete: PagesFunction<Env> = async (context) => {
  const { uid } = await requireAccountUser(context);
  const id = (context.params as { id?: string }).id ?? '';
  if (!id || !(await revokeAccessToken(context.env.DB, uid, id))) throw new AppError('ACCESS_TOKEN_NOT_FOUND');

  await recordAuthEvent(context.env.DB, context.request, {
    eventType: 'access_token_revoke',
    outcome: 'success',
    userId: uid,
    clientId: accessTokenClientId(id),
    metadata: { accessTokenId: id },
  }, context.env);

  return rawJson({ ok: true, revokedId: id });
};
