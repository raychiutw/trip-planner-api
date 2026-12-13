/**
 * Rate limit middleware — V2-P6 brute force defence
 *
 * 用 D1 rate_limit_buckets table（migration 0035）做 sliding window + lockout。
 *
 * Usage:
 *   const result = await checkRateLimit(env, `login:${ip}`, {
 *     maxAttempts: 5, windowMs: 15 * 60 * 1000, lockoutMs: 30 * 60 * 1000,
 *   });
 *   if (!result.ok) {
 *     return new Response(null, {
 *       status: 429,
 *       headers: { 'Retry-After': String(result.retryAfter) },
 *     });
 *   }
 *
 * 失敗時 caller 自己 increment（成功 login 不該 count；失敗 login 才 count）。
 * 用法 pattern:
 *   1. checkRateLimit() before processing
 *   2. 若 process 成功 → resetRateLimit() 清 counter
 *   3. 若 process 失敗 → bumpRateLimit() count++
 */
import type { D1Database } from '@cloudflare/workers-types';
import { buildRateLimitResponse } from '../errors';
import { ERROR_MESSAGES } from '../types';

interface RateLimitConfig {
  maxAttempts: number;
  windowMs: number;
  lockoutMs: number;
}

interface RateLimitRow {
  bucket_key: string;
  count: number;
  window_start: number;
  locked_until: number | null;
}

export interface RateLimitResult {
  /** True if not currently locked + count within limit */
  ok: boolean;
  /** Seconds until next attempt allowed (only when ok=false) */
  retryAfter?: number;
  /** Current count in window */
  count?: number;
}

/**
 * Check rate limit for given bucket key。**Doesn't increment** — caller decides
 * when to bump (typically on failed attempt only)。
 */
export async function checkRateLimit(
  db: D1Database,
  key: string,
  config: RateLimitConfig,
): Promise<RateLimitResult> {
  const row = await bucketSelect(db, key).first<RateLimitRow>();
  return evaluateBucket(row, config);
}

/** checkRateLimit 讀 bucket 的語句；可與其他讀取放進同一個 DB.batch（一次往返），結果交給 evaluateBucket。 */
export function bucketSelect(db: D1Database, key: string) {
  return db
    .prepare('SELECT bucket_key, count, window_start, locked_until FROM rate_limit_buckets WHERE bucket_key = ?')
    .bind(key);
}

/** checkRateLimit 的判斷本體（純函式）：row 為 null／undefined = 沒有 bucket。 */
export function evaluateBucket(
  row: RateLimitRow | null | undefined,
  config: RateLimitConfig,
  now = Date.now(),
): RateLimitResult {
  if (!row) return { ok: true, count: 0 };

  // Locked?
  if (row.locked_until && row.locked_until > now) {
    return { ok: false, retryAfter: Math.ceil((row.locked_until - now) / 1000) };
  }

  // Window expired? (count 視為 0 — bump 時會 reset window)
  if (row.window_start + config.windowMs < now) {
    return { ok: true, count: 0 };
  }

  return { ok: true, count: row.count };
}

/**
 * Increment rate limit count + maybe lock if exceeded。Call after a failed attempt。
 *
 * Atomic INSERT...ON CONFLICT 單 SQL upsert，避免 read-then-replace race
 * （poi-favorites-rename §3.3, design.md D16）。
 *
 * 語意保持與原 read-then-replace 完全相同：
 *   - new bucket → count=1, window_start=now, no lock
 *   - within window → count+1, window_start 不動
 *   - window expired → 重置 count=1, window_start=now, 清 lock
 *   - count+1 > maxAttempts 且 window 未過期 → 設 locked_until=now+lockoutMs
 *
 * Schema 沿用 0035 (rate_limit_buckets / window_start + locked_until)；
 * 沒有 expires_at 欄位，window 過期判斷用 window_start + windowMs < now。
 */
export async function bumpRateLimit(
  db: D1Database,
  key: string,
  config: RateLimitConfig,
): Promise<RateLimitResult> {
  const now = Date.now();
  const lockExpiry = now + config.lockoutMs;

  const row = await db
    .prepare(
      `INSERT INTO rate_limit_buckets (bucket_key, count, window_start, locked_until)
       VALUES (?, 1, ?, NULL)
       ON CONFLICT(bucket_key) DO UPDATE
       SET
         count = CASE WHEN window_start + ? < ? THEN 1 ELSE count + 1 END,
         window_start = CASE WHEN window_start + ? < ? THEN ? ELSE window_start END,
         locked_until = CASE
           WHEN window_start + ? < ? THEN NULL
           WHEN count + 1 > ? THEN ?
           ELSE locked_until
         END
       RETURNING count, window_start, locked_until`,
    )
    .bind(
      key, now,
      config.windowMs, now,
      config.windowMs, now, now,
      config.windowMs, now,
      config.maxAttempts, lockExpiry,
    )
    .first<{ count: number; window_start: number; locked_until: number | null }>();

  if (!row) {
    // 防禦性 fallback：D1 INSERT...ON CONFLICT...RETURNING 在 production 永遠回 row。
    // null 主要出現在 mock-based unit test 沒實作 RETURNING 的情形 — 此時當 fresh
    // first-attempt 處理（count=1, no lock）保留語意連續性，不阻擋 caller 流程。
    return { ok: true, count: 1 };
  }

  if (row.locked_until && row.locked_until > now) {
    return { ok: false, retryAfter: Math.ceil((row.locked_until - now) / 1000), count: row.count };
  }
  return { ok: true, count: row.count };
}

/** 階梯式鎖定設定：每累積 maxAttempts 次嘗試鎖一次；第 N 次鎖的時間取 lockoutMs[N-1]，超過的沿用最後一個。 */
export interface TieredLockConfig {
  maxAttempts: number;
  /** 超過這段時間沒有新的嘗試就整個歸零（含階段）。 */
  windowMs: number;
  lockoutMs: readonly [number, ...number[]];
}

/**
 * 階梯式鎖定的「保留一次嘗試」：單一原子語句完成遞增、鎖定判斷與換階段。
 *
 *   第 maxAttempts+1 次嘗試觸發鎖定（那一次本身也被擋）→ 鎖 lockoutMs[0]；
 *   鎖定期間的嘗試不計數；鎖定到期後自動開新的一輪（下一次嘗試算第 1 次）；
 *   再累積 maxAttempts 次 → 鎖 lockoutMs[1]；之後每輪都沿用最後一個時間。
 * 回傳 ok=false 表示這次嘗試被擋（已鎖定，或剛好觸發鎖定）。成功時由呼叫端 resetRateLimit 整組清零。
 */
export async function bumpTieredLock(db: D1Database, key: string, cfg: TieredLockConfig): Promise<RateLimitResult> {
  const now = Date.now();
  const first = cfg.lockoutMs[0];
  const rest = cfg.lockoutMs[1] ?? first;
  const row = await db
    .prepare(
      `INSERT INTO rate_limit_buckets (bucket_key, count, window_start, locked_until, lock_level)
       VALUES (?1, 1, ?2, NULL, 0)
       ON CONFLICT(bucket_key) DO UPDATE SET
         count = CASE
           WHEN window_start + ?3 < ?2 THEN 1
           WHEN locked_until > ?2 THEN count
           WHEN locked_until IS NOT NULL THEN 1
           ELSE count + 1 END,
         window_start = CASE WHEN window_start + ?3 < ?2 THEN ?2 ELSE window_start END,
         locked_until = CASE
           WHEN window_start + ?3 < ?2 THEN NULL
           WHEN locked_until > ?2 THEN locked_until
           WHEN locked_until IS NOT NULL THEN NULL
           WHEN count + 1 > ?4 THEN ?2 + CASE WHEN lock_level = 0 THEN ?5 ELSE ?6 END
           ELSE NULL END,
         lock_level = CASE
           WHEN window_start + ?3 < ?2 THEN 0
           WHEN locked_until IS NOT NULL THEN lock_level
           WHEN count + 1 > ?4 THEN lock_level + 1
           ELSE lock_level END
       RETURNING count, locked_until`,
    )
    .bind(key, now, cfg.windowMs, cfg.maxAttempts, first, rest)
    .first<{ count: number; locked_until: number | null }>();
  if (row?.locked_until && row.locked_until > now) {
    return { ok: false, retryAfter: Math.ceil((row.locked_until - now) / 1000), count: row.count };
  }
  return { ok: true, count: row?.count ?? 1 };
}

/**
 * 退還一次先前「保留」的嘗試（count 減 1，最低 0）。
 * 用於「驗證前先保留、成功再退還」：計數因此只等於淨失敗數。已被鎖定的 bucket 不退還。
 */
export async function refundRateLimit(db: D1Database, key: string): Promise<void> {
  await db
    .prepare('UPDATE rate_limit_buckets SET count = MAX(count - 1, 0) WHERE bucket_key = ? AND (locked_until IS NULL OR locked_until <= ?)')
    .bind(key, Date.now())
    .run();
}

/**
 * Reset counter on successful attempt — prevent legitimate user being locked
 * out from accumulated previous failures。
 */
export async function resetRateLimit(db: D1Database, key: string): Promise<void> {
  await db
    .prepare('DELETE FROM rate_limit_buckets WHERE bucket_key = ?')
    .bind(key)
    .run();
}

/**
 * Extract client IP from CF-Connecting-IP header (Cloudflare adds this on edge)。
 * Fallback to 'unknown' so all attempts in dev share a bucket。
 */
export function clientIp(request: Request): string {
  return request.headers.get('CF-Connecting-IP') ?? 'unknown';
}

/** Common config presets */
export const RATE_LIMITS = {
  // Anti brute-force login: 5 attempts / 15min window, 30min lockout
  LOGIN: { maxAttempts: 5, windowMs: 15 * 60 * 1000, lockoutMs: 30 * 60 * 1000 },
  // 登入 IP × 帳號：錯 10 次鎖 10 分鐘，鎖完再錯 10 次鎖 30 分鐘（之後每輪 30 分鐘）；24 小時沒有新的嘗試就歸零。
  LOGIN_PAIR: { maxAttempts: 10, windowMs: 24 * 60 * 60 * 1000, lockoutMs: [10 * 60 * 1000, 30 * 60 * 1000] } as TieredLockConfig,
  // 登入 per-IP：只計「失敗」且成功不清零（否則攻擊者穿插自己的成功登入就能無限試別人的帳號）。
  // 門檻 50 次：只負責擋單一 IP 對大量帳號的撞庫；要比「IP × 帳號」的階梯（10＋10）寬鬆，才不會干擾它，也不會誤鎖共用 NAT 的正常使用者。
  LOGIN_IP: { maxAttempts: 50, windowMs: 15 * 60 * 1000, lockoutMs: 30 * 60 * 1000 },
  // Signup spam protection: 10 attempts / 1h window, 1h lockout.
  // (Was 3/h per autoplan; bumped — too tight for dev self-testing + shared NAT IP)
  SIGNUP: { maxAttempts: 10, windowMs: 60 * 60 * 1000, lockoutMs: 60 * 60 * 1000 },
  // Password reset abuse: 3 attempts / 1h window, 1h lockout
  FORGOT_PASSWORD: { maxAttempts: 3, windowMs: 60 * 60 * 1000, lockoutMs: 60 * 60 * 1000 },
  // OAuth token endpoint per-client: 100 attempts / minute, 5min lockout
  OAUTH_TOKEN: { maxAttempts: 100, windowMs: 60 * 1000, lockoutMs: 5 * 60 * 1000 },
  // v2.33.103 SEC-7：OAuth token endpoint per-IP — 防 PBKDF2 amplification DoS。
  // Confidential client_secret 驗證走 PBKDF2 (100k iter ~50ms CPU)。Attacker
  // 用同 client_id 反覆送 wrong secret，per-client_id bucket 擋在 100/min 但
  // 前 100 個 request 已經燒 ~5s CPU。加 per-IP 50/min cap 提前擋掉。
  OAUTH_TOKEN_PER_IP: { maxAttempts: 50, windowMs: 60 * 1000, lockoutMs: 5 * 60 * 1000 },
  // #115：已快取（oauth_cimd_clients 未過期）的 CIMD client 改計 (client_id, IP)，取代上面的每 IP 額度。
  // 平台型 MCP client（claude.ai）的 refresh 都從少數出口 IP 送出，50／分鎖 5 分鐘會誤鎖整個平台。
  // 只放寬「不會放大成本」的這一類：CIMD 一律 public client（沒有 PBKDF2）、已快取就不對外抓取。
  OAUTH_TOKEN_CIMD_CLIENT_IP: { maxAttempts: 300, windowMs: 60 * 1000, lockoutMs: 60 * 1000 },
  // #115 owner 補充：同一 IP 合計所有已快取 CIMD client 的上限。疊在上面的 (client_id, IP) 之上，
  // 防攻擊者自架多份 CIMD 文件、讓它們進快取後把 300／分乘上文件數。
  OAUTH_TOKEN_CIMD_IP_TOTAL: { maxAttempts: 1000, windowMs: 60 * 1000, lockoutMs: 60 * 1000 },
  // Saved POI write per-user: 10/min window, locked until window end.
  // 防 POI enumeration oracle attack — too-fast POSTs probe non-existent poiId 404s.
  // lockoutMs must be > 0：當 newCount > maxAttempts 時 bumpRateLimit 才把 locked_until
  // 設成 now+lockoutMs，下一次 checkRateLimit 才能 reject。lockoutMs=0 會 collide with
  // bump 時間戳，rate limit 失效。set 60s 對齊 window 1 分鐘節奏。
  SAVED_POIS_WRITE: { maxAttempts: 10, windowMs: 60 * 1000, lockoutMs: 60 * 1000 },
  // POI favorites write per-user: 10/min window, 60s lockout.
  // poi-favorites-rename §3.4 — 與 SAVED_POIS_WRITE 等值；bucket key 形態 `poi-favorites-post:user:${userId}`。
  POI_FAVORITES_WRITE: { maxAttempts: 10, windowMs: 60 * 1000, lockoutMs: 60 * 1000 },
  // v2.33.105 SEC-2：poi-favorites endpoints pre-gate per-IP throttle，防
  // unauthenticated attacker hammer poi-favorites 端點。寬鬆設定（200/5min/IP），正常 user 完全
  // 不會打中（人類速度遠低於每秒 1 個 favorite）；攻擊者 100 個 concurrent
  // POST 觸 lock。
  POI_FAVORITES_PRE_GATE_IP: { maxAttempts: 200, windowMs: 5 * 60 * 1000, lockoutMs: 5 * 60 * 1000 },
  // v2.33.42 security audit: public anonymous endpoints — 防 paid quota DoS.
  // 200/24h per IP 對 normal user 完全沒影響但能擋自動化 scanner。
  REPORTS_PER_IP: { maxAttempts: 200, windowMs: 24 * 60 * 60 * 1000, lockoutMs: 60 * 60 * 1000 },
  // Google Routes API ~$5/1000 — 嚴一點。
  ROUTE_PER_IP: { maxAttempts: 100, windowMs: 24 * 60 * 60 * 1000, lockoutMs: 60 * 60 * 1000 },
  // Google Places Text Search ~$32/1000 — 最嚴。auth'd user 不會打中（autocomplete 已有 1000/24h）。
  POI_SEARCH_PER_USER: { maxAttempts: 200, windowMs: 24 * 60 * 60 * 1000, lockoutMs: 60 * 60 * 1000 },
  MAPS_LOAD_PER_IP: { maxAttempts: 300, windowMs: 24 * 60 * 60 * 1000, lockoutMs: 60 * 60 * 1000 },
  // v2.39.0: public share view GET /api/share/:token — anonymous, paid-quota +
  // write-amplification (view_count) DoS guard. 200/24h/IP：正常 recipient 完全
  // 打不中（不同 IP），但擋掉 single-IP 掃 token / 灌瀏覽數。
  SHARE_VIEW_PER_IP: { maxAttempts: 200, windowMs: 24 * 60 * 60 * 1000, lockoutMs: 60 * 60 * 1000 },
  // v2.40.0: clone-share per authenticated user — each clone runs hundreds of D1
  // subrequests (findOrCreatePoi loop + chunked inserts); cap repetition on top of the
  // absolute MAX_TRIPS_PER_USER. 10/hr is generous for humans, blocks loop abuse.
  CLONE_PER_USER: { maxAttempts: 10, windowMs: 60 * 60 * 1000, lockoutMs: 60 * 60 * 1000 },
  // v2.42.0: clone per-IP pre-gate (defence-in-depth on top of per-user) — blocks a
  // single IP cycling throwaway accounts to amplify clone subrequests. 30/hr/IP.
  CLONE_PER_IP: { maxAttempts: 30, windowMs: 60 * 60 * 1000, lockoutMs: 60 * 60 * 1000 },
  // #119：新建行程（POST /api/trips，含公開 MCP createTrip）比照 clone 做 per-user＋per-IP 兩層，
  // 疊在 MAX_TRIPS_PER_USER 之上。建立空行程比 clone 便宜，門檻放寬一級：30/hr/帳號、60/hr/IP，
  // 真人建立行程的節奏打不中；擋的是持 trips:write 的第三方迴圈灌空行程。經 MCP 時 IP＝cred:<id>（per-credential）。
  TRIP_CREATE_PER_USER: { maxAttempts: 30, windowMs: 60 * 60 * 1000, lockoutMs: 60 * 60 * 1000 },
  TRIP_CREATE_PER_IP: { maxAttempts: 60, windowMs: 60 * 60 * 1000, lockoutMs: 60 * 60 * 1000 },
  // #120：匯入（POST /api/trips/import，含 MCP importTrip）。owner 決定與新建同值，但常數獨立，日後可各自調整；bucket 為 trip-import:*。
  TRIP_IMPORT_PER_USER: { maxAttempts: 30, windowMs: 60 * 60 * 1000, lockoutMs: 60 * 60 * 1000 },
  TRIP_IMPORT_PER_IP: { maxAttempts: 60, windowMs: 60 * 60 * 1000, lockoutMs: 60 * 60 * 1000 },
  // #1597：重算交通每帳號 — 整趟重算最多 ~47 次付費 Google Routes（~$5/1000）。30/hr 容得下連續編輯
  // 行程的自動重算，worst case 每帳號每小時約 1400 次呼叫；超過鎖 10 分鐘。與舊入口同值。
  RECOMPUTE_TRAVEL_PER_USER: { maxAttempts: 30, windowMs: 60 * 60 * 1000, lockoutMs: 10 * 60 * 1000 },
  SEGMENT_TRAVEL_PER_USER: { maxAttempts: 60, windowMs: 60 * 60 * 1000, lockoutMs: 10 * 60 * 1000 },
  POI_ENRICH_PER_USER: { maxAttempts: 20, windowMs: 60 * 60 * 1000, lockoutMs: 60 * 60 * 1000 },
  INVITATION_PER_USER: { maxAttempts: 20, windowMs: 60 * 60 * 1000, lockoutMs: 60 * 60 * 1000 },
} as const;

/**
 * 每帳號 bucket 的「檢查＋計數」：未超過回 null 並計入這一次；超過回 429
 *（nested SYS_RATE_LIMIT + Retry-After 秒數，前端 ApiError.retryAfter 已能讀）。
 * 第 maxAttempts+1 次起被擋；鎖定期間的請求不再延長鎖定。
 */
export async function consumeUserBucket(
  db: D1Database,
  key: string,
  config: RateLimitConfig,
): Promise<Response | null> {
  const pre = await checkRateLimit(db, key, config);
  const res = pre.ok ? await bumpRateLimit(db, key, config) : pre;
  if (res.ok) return null;
  return buildRateLimitResponse(res.retryAfter ?? Math.ceil(config.lockoutMs / 1000), {
    error: { code: 'SYS_RATE_LIMIT', message: ERROR_MESSAGES.SYS_RATE_LIMIT },
  });
}

/**
 * per-IP 預檢＋per-user 兩層限流（新建行程、匯入共用）：依序計入 `<prefix>:ip:<IP>` 與 `<prefix>:user:<userId>`，
 * 任一層超過即回該層的 429（IP 層先擋時不計入 user 層）；都通過回 null。經 MCP 時 clientIp＝cred:<id>，即 per-credential。
 */
export async function consumeIpAndUserBuckets(
  db: D1Database,
  request: Request,
  prefix: string,
  userId: string,
  limits: { perIp: RateLimitConfig; perUser: RateLimitConfig },
): Promise<Response | null> {
  return (await consumeUserBucket(db, `${prefix}:ip:${clientIp(request)}`, limits.perIp))
    ?? consumeUserBucket(db, `${prefix}:user:${userId}`, limits.perUser);
}
