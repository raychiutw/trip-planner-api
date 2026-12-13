/**
 * GET /api/public-config
 *
 * Public capability probe — tells unauthenticated clients which optional providers
 * are configured for this deployment so the UI can hide buttons that would lead
 * to a 503. No secrets are exposed; we only signal "configured / not configured".
 *
 * Response: { providers: { google: boolean }, features: { passwordSignup: boolean } }
 *
 * NOTE: keep this endpoint side-effect-free (no D1 writes, no state tokens).
 * It runs on every login/signup page load, so any work done here multiplies.
 */
import type { Env } from '../../env';
import { isEmailConfigured } from '../../lib/email';

export const onRequestGet: PagesFunction<Env> = (context) => {
  const env = context.env;
  return new Response(
    JSON.stringify({
      providers: {
        // 相容欄位：Google 登入已移除（trip-planner#1643），web 登入頁仍讀它，恆為 false。
        google: false,
      },
      features: {
        passwordSignup: true,
        emailVerification: isEmailConfigured(env),
      },
    }),
    {
      status: 200,
      headers: {
        'content-type': 'application/json',
        // Short cache; values change only on env update which redeploys.
        'cache-control': 'public, max-age=60',
      },
    },
  );
};
