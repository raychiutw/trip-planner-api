/**
 * alertAdminTelegram — send admin notification via Telegram Bot API.
 *
 * Used for silent-fail recovery (email send failed, trigger fetch failed,
 * config missing, etc). Reuses the same TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID
 * (admin chat) as scripts/daily-check.
 *
 * Behaviour:
 * - env missing → console.warn + return（不 throw，避免影響 caller）
 * - fetch throw / non-2xx → console.error + return（fire-and-forget alert）
 * - 5s abort timeout
 * - 回傳 true＝Telegram 確認送出；未設定或失敗＝false（呼叫端可據此重試，既有呼叫端忽略即可）
 *
 * Q10 decision: only Bearer auth on mailer endpoint, no IP ACL.
 * Q12 decision: no rate limit per IP.
 *
 * Defined in 2026-05-02-email-and-trigger-silent-fail-fix proposal.
 */

interface AlertEnv {
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
}

export async function alertAdminTelegram(env: AlertEnv, message: string): Promise<boolean> {
  const token = env.TELEGRAM_BOT_TOKEN;
  const chatId = env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) {
    // v2.33.134: 從 console.warn 提到 console.error — 之前 warn 在 wrangler tail
    // 預設 filter 掉，user forgot-password 530 alert 沒響但 log 看不到原因。
    console.error('[alert] SKIP — TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID not set', {
      hasToken: !!token,
      hasChatId: !!chatId,
    });
    return false;
  }
  // 不 log bot token（連前綴都不行）與 chat id；只留訊息長度與耗時，足以追呼叫鏈
  console.log('[alert] sending', { msgLen: message.length });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5_000);
  const t0 = Date.now();
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: `🚨 [Tripline] ${message}`,
      }),
      signal: ctrl.signal,
    });
    const elapsedMs = Date.now() - t0;
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      console.error('[alert] Telegram API non-2xx', {
        status: res.status,
        body: errText.slice(0, 200),
        elapsedMs,
      });
      return false;
    }
    console.log('[alert] sent OK', { status: res.status, elapsedMs });
    return true;
  } catch (err) {
    const elapsedMs = Date.now() - t0;
    console.error('[alert] Telegram fetch failed', {
      error: err instanceof Error ? err.message : String(err),
      elapsedMs,
      aborted: ctrl.signal.aborted,
    });
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export interface ThrottledAlertEnv extends AlertEnv {
  DB: D1Database;
}

export async function alertAdminTelegramThrottled(
  env: ThrottledAlertEnv,
  key: string,
  windowMs: number,
  message: (count: number) => string,
): Promise<boolean> {
  const now = Date.now();
  const row = await env.DB
    .prepare(
      `INSERT INTO rate_limit_buckets (bucket_key, count, window_start, locked_until)
       VALUES (?1, 1, 0, NULL)
       ON CONFLICT(bucket_key) DO UPDATE SET count = count + 1
       RETURNING count, window_start`,
    )
    .bind(key)
    .first<{ count: number; window_start: number }>();
  if (!row || row.window_start + windowMs > now) return false;
  const claimed = await env.DB
    .prepare('UPDATE rate_limit_buckets SET count = count - ?1, window_start = ?2 WHERE bucket_key = ?3 AND window_start = ?4')
    .bind(row.count, now, key, row.window_start)
    .run();
  if (!claimed.meta.changes) return false;
  return alertAdminTelegram(env, message(row.count));
}
