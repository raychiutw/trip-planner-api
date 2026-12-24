import type { D1Database } from '@cloudflare/workers-types';
import { verifyPassword } from './password';
import { bumpRateLimit, checkRateLimit, RATE_LIMITS } from './rate-limit';

export type CurrentPasswordCheck =
  | { ok: true }
  | { ok: false; reason: 'no_password' }
  | { ok: false; reason: 'invalid'; retryAfter: number | null };

/** 該帳號的 local 密碼 hash（沒有則 null）。GET 與 DELETE 共用，避免兩處判斷漂移。 */
export async function findLocalPasswordHash(db: D1Database, userId: string): Promise<string | null> {
  const row = await db
    .prepare(`SELECT password_hash FROM auth_identities WHERE user_id = ? AND provider = 'local' AND password_hash IS NOT NULL`)
    .bind(userId)
    .first<{ password_hash: string }>();
  return row?.password_hash ?? null;
}

export async function currentPasswordLockout(db: D1Database, limitKey: string): Promise<number | null> {
  const check = await checkRateLimit(db, limitKey, RATE_LIMITS.LOGIN);
  return check.ok ? null : check.retryAfter ?? 60;
}

export async function checkCurrentPassword(
  db: D1Database,
  userId: string,
  password: string,
  limitKey: string,
): Promise<CurrentPasswordCheck> {
  const hash = await findLocalPasswordHash(db, userId);
  if (!hash) return { ok: false, reason: 'no_password' };
  if (password && (await verifyPassword(password, hash))) return { ok: true };
  const bumped = await bumpRateLimit(db, limitKey, RATE_LIMITS.LOGIN);
  return { ok: false, reason: 'invalid', retryAfter: bumped.ok ? null : bumped.retryAfter ?? 60 };
}
