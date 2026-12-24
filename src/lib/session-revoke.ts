import { AppError, buildRateLimitResponse } from '../errors';
import type { Env } from '../env';
import { ERROR_MESSAGES } from '../types';
import { recordAuthEvent } from './auth-audit';
import { checkCurrentPassword, currentPasswordLockout } from './current-password';
import { resetRateLimit } from './rate-limit';

export type SessionRevokeScope = 'others' | 'single';

interface SessionRevokeGate {
  succeeded(result: Record<string, unknown>): Promise<void>;
  failed(reason: 'not_found' | 'revoke_failed', result?: Record<string, unknown>): Promise<void>;
}

async function readPassword(request: Request): Promise<string | undefined> {
  const text = await request.text();
  if (!text.trim()) return undefined;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new AppError('DATA_VALIDATION', 'JSON 格式無效');
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new AppError('DATA_VALIDATION', 'body 必須是 JSON 物件');
  }
  const { password } = body as { password?: unknown };
  if (password !== undefined && typeof password !== 'string') {
    throw new AppError('DATA_VALIDATION', '欄位不正確：password');
  }
  return password;
}

export async function openSessionRevoke(
  env: Env,
  request: Request,
  userId: string,
  scope: SessionRevokeScope,
): Promise<SessionRevokeGate | Response> {
  let passwordVerified = false;
  const audit = (outcome: 'success' | 'failure', failureReason?: string, result?: Record<string, unknown>) =>
    recordAuthEvent(env.DB, request, {
      eventType: 'session_revoke',
      outcome,
      userId,
      failureReason,
      metadata: { scope, password_verified: passwordVerified, ...result },
    }, env);
  const limited = (retryAfter: number) =>
    buildRateLimitResponse(retryAfter, {
      error: { code: 'SESSION_REVOKE_RATE_LIMITED', message: ERROR_MESSAGES.SESSION_REVOKE_RATE_LIMITED },
    });

  let password: string | undefined;
  try {
    password = await readPassword(request);
  } catch (err) {
    await audit('failure', 'invalid_body');
    throw err;
  }

  if (password !== undefined) {
    const limitKey = `session-revoke:${userId}`;
    const lockedFor = await currentPasswordLockout(env.DB, limitKey);
    if (lockedFor !== null) {
      await audit('failure', 'rate_limited');
      return limited(lockedFor);
    }
    const checked = await checkCurrentPassword(env.DB, userId, password, limitKey);
    if (!checked.ok) {
      if (checked.reason === 'no_password') {
        await audit('failure', 'no_password');
        throw new AppError('SESSION_REVOKE_NO_PASSWORD');
      }
      await audit('failure', 'password_invalid');
      if (checked.retryAfter !== null) return limited(checked.retryAfter);
      throw new AppError('SESSION_REVOKE_PASSWORD_INVALID');
    }
    await resetRateLimit(env.DB, limitKey);
    passwordVerified = true;
  }

  return {
    succeeded: (result) => audit('success', undefined, result),
    failed: (reason, result) => audit('failure', reason, result),
  };
}
