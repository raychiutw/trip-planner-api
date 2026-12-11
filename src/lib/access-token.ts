/**
 * 存取權杖（ADR-0014、#1768）：使用者自己產生、貼進第三方工具的長效憑證，只能用在公開 MCP。
 *
 * - 格式：`tripline_pat_` ＋ 32 bytes 隨機值（base62，43 字元）＋ CRC32 checksum（base62，6 字元）。
 *   前綴讓 secret scanning 認得；checksum 讓打錯或亂造的字串不必查 DB 就能拒絕。
 * - 只存 SHA-256 雜湊（`access_tokens.token_hash`），明文只在建立當下回傳一次。
 * - `resolveAccessToken` 是存取權杖的唯一解析入口：明文 → `AuthData`（帶 `scopes` 與 `delegated`），
 *   無效、已撤銷、已過期、閒置失效、使用者不存在或被停權一律回 null（fail closed，不區分原因）。
 * - 有效＝未撤銷、未到期、且未閒置失效（最後使用時間，從未使用則建立時間，在 90 天內；#111）。
 */
import type { AuthData, TripRange } from '../types';
import { ACCESS_TOKEN_PREFIX, crc32Base62, generateRandomBase62, isWellFormedAccessToken } from './access-token-format';
import { sha256Base64Url } from './crypto';
import { ACCESS_SCOPES, type AccessScope } from './permissions';

export { ACCESS_TOKEN_PREFIX, isWellFormedAccessToken, looksLikeAccessToken } from './access-token-format';

/** 每位使用者同時有效的存取權杖上限。 */
export const ACCESS_TOKEN_LIMIT_PER_USER = 10;
/** 到期天數上限。建立時必填（1–90），介面預設的 30 天由 client 帶（#111）。 */
export const ACCESS_TOKEN_MAX_DAYS = 90;
/** 閒置失效：最後使用（從未使用則建立）超過這麼多天即失效（#111）。 */
export const ACCESS_TOKEN_IDLE_DAYS = 90;
/** 建立時未指定存取範圍時的預設：只讀行程。 */
export const DEFAULT_ACCESS_SCOPES: readonly AccessScope[] = ['trips:read'];
/**
 * 指定行程的建立檢查（存取權杖、MCP OAuth 同意共用）：`tripIds`（已去重）是否都是使用者目前所屬的行程。
 * 之後被移出就自動碰不到，由權限 chokepoint 即時判定，這裡只管建立當下。
 */
export async function tripsAllBelongToUser(db: D1Database, userId: string, tripIds: readonly string[]): Promise<boolean> {
  const row = await db
    .prepare('SELECT COUNT(DISTINCT trip_id) AS n FROM trip_permissions WHERE user_id = ? AND trip_id IN (SELECT value FROM json_each(?))')
    .bind(userId, JSON.stringify(tripIds))
    .first<{ n: number }>();
  return (row?.n ?? 0) === tripIds.length;
}
/** last_used_at 最多每分鐘寫一次，避免每個 MCP 請求都多一次 D1 寫入。 */
const LAST_USED_THROTTLE_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const IDLE_MS = ACCESS_TOKEN_IDLE_DAYS * DAY_MS;

/** 「有效」的 SQL 條件（別名 t 可省略），綁兩個參數：now、閒置門檻（now − 90 天）。與 isActive 同一套定義。 */
const ACTIVE_SQL = 'revoked_at IS NULL AND expires_at > ? AND COALESCE(last_used_at, created_at) > ?';
const activeBinds = (now: number) => [now, now - IDLE_MS] as const;

function isActive(row: { revoked_at: number | null; expires_at: number; last_used_at: number | null; created_at: number }, now: number): boolean {
  return row.revoked_at === null && row.expires_at > now && (row.last_used_at ?? row.created_at) > now - IDLE_MS;
}

/** 存取權杖在 AuthData.clientId 的值：固定的虛擬 id，`client_apps` 沒有對應列，絕不等於第一方 client。 */
export const accessTokenClientId = (id: string) => `pat:${id}`;

/** 產生一張新的存取權杖明文。 */
export function generateAccessToken(): string {
  const random = generateRandomBase62();
  return `${ACCESS_TOKEN_PREFIX}${random}${crc32Base62(random)}`;
}

export interface AccessTokenSummary {
  id: string;
  name: string;
  tokenHint: string;
  scopes: AccessScope[];
  tripRange: TripRange;
  expiresAt: string;
  lastUsedAt: string | null;
  createdAt: string;
}

interface AccessTokenRow {
  id: string;
  name: string;
  token_hint: string;
  scopes: string;
  trip_range: string;
  expires_at: number;
  last_used_at: number | null;
  created_at: number;
}

const iso = (ms: number) => new Date(ms).toISOString();

function parseScopes(raw: string): AccessScope[] {
  try {
    const v = JSON.parse(raw) as unknown;
    if (!Array.isArray(v)) return [];
    return v.filter((s): s is AccessScope => typeof s === 'string' && (ACCESS_SCOPES as readonly string[]).includes(s));
  } catch {
    return [];
  }
}

/** 壞掉的行程範圍視為「指定 0 個行程」（fail closed），不會變成「全部行程」。 */
function parseTripRange(raw: string): TripRange {
  try {
    const v = JSON.parse(raw) as { kind?: unknown; tripIds?: unknown };
    if (v?.kind === 'all') return { kind: 'all' };
    if (v?.kind === 'selected' && Array.isArray(v.tripIds)) {
      return { kind: 'selected', tripIds: v.tripIds.filter((t): t is string => typeof t === 'string') };
    }
  } catch { /* fall through */ }
  return { kind: 'selected', tripIds: [] };
}

function toSummary(row: AccessTokenRow): AccessTokenSummary {
  return {
    id: row.id,
    name: row.name,
    tokenHint: row.token_hint,
    scopes: parseScopes(row.scopes),
    tripRange: parseTripRange(row.trip_range),
    expiresAt: iso(row.expires_at),
    lastUsedAt: row.last_used_at === null ? null : iso(row.last_used_at),
    createdAt: iso(row.created_at),
  };
}

export interface CreateAccessTokenInput {
  userId: string;
  name: string;
  scopes: readonly AccessScope[];
  tripRange: TripRange;
  expiresInDays: number;
}

/**
 * 建立存取權杖。已達上限回 null（上限檢查與寫入是同一條 INSERT … SELECT，併發也不會超過）。
 * 輸入由呼叫端驗證過。
 */
export async function createAccessToken(
  db: D1Database,
  input: CreateAccessTokenInput,
  now = Date.now(),
): Promise<{ token: string; accessToken: AccessTokenSummary } | null> {
  const token = generateAccessToken();
  const id = `at_${crypto.randomUUID()}`;
  const row: AccessTokenRow = {
    id,
    name: input.name,
    token_hint: token.slice(-4),
    scopes: JSON.stringify([...new Set(input.scopes)]),
    trip_range: JSON.stringify(input.tripRange),
    expires_at: now + input.expiresInDays * DAY_MS,
    last_used_at: null,
    created_at: now,
  };
  const res = await db
    .prepare(
      `INSERT INTO access_tokens (id, user_id, name, token_hash, token_hint, scopes, trip_range, expires_at, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE (SELECT COUNT(*) FROM access_tokens
                WHERE user_id = ? AND ${ACTIVE_SQL}) < ?`,
    )
    .bind(
      id, input.userId, row.name, await sha256Base64Url(token), row.token_hint, row.scopes, row.trip_range, row.expires_at, row.created_at,
      input.userId, ...activeBinds(now), ACCESS_TOKEN_LIMIT_PER_USER,
    )
    .run();
  if ((res.meta?.changes ?? 0) !== 1) return null;
  return { token, accessToken: toSummary(row) };
}

/** 列出使用者有效的存取權杖，新到舊。不含雜湊與明文。 */
export async function listAccessTokens(db: D1Database, userId: string, now = Date.now()): Promise<AccessTokenSummary[]> {
  const { results } = await db
    .prepare(
      `SELECT id, name, token_hint, scopes, trip_range, expires_at, last_used_at, created_at
         FROM access_tokens
        WHERE user_id = ? AND ${ACTIVE_SQL}
        ORDER BY created_at DESC, id`,
    )
    .bind(userId, ...activeBinds(now))
    .all<AccessTokenRow>();
  return (results ?? []).map(toSummary);
}

/** 撤銷自己的存取權杖。不存在、不是自己的、已撤銷一律回 false（不洩漏存在與否）。 */
export async function revokeAccessToken(db: D1Database, userId: string, id: string, now = Date.now()): Promise<boolean> {
  const res = await db
    .prepare('UPDATE access_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL')
    .bind(now, id, userId)
    .run();
  return (res.meta?.changes ?? 0) === 1;
}

/**
 * 撤銷使用者所有尚未撤銷的存取權杖（改密碼時使用者選擇「同時撤銷所有存取權杖」，#111）。
 * 回傳被撤銷的 id（呼叫端逐張寫稽核）。
 */
export async function revokeAllAccessTokens(db: D1Database, userId: string, now = Date.now()): Promise<string[]> {
  const { results } = await db
    .prepare('UPDATE access_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL RETURNING id')
    .bind(now, userId)
    .all<{ id: string }>();
  return (results ?? []).map((r) => r.id);
}

interface ResolveRow {
  id: string;
  name: string;
  user_id: string;
  scopes: string;
  trip_range: string;
  expires_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
  created_at: number;
  u_email: string | null;
  u_status: string | null;
}

/**
 * 存取權杖的解析入口：明文 → AuthData。
 *
 * 回傳的 AuthData 一定帶 `scopes`（陣列）與 `delegated`（kind `access_token`），
 * clientId 是 `pat:<id>`（不是第一方 client），所以下游權限函式一律以存取範圍＋行程範圍判定。
 * 格式不對、checksum 錯、查無、已撤銷、已過期、閒置失效、使用者不存在或被停權 → null。
 */
export async function resolveAccessToken(db: D1Database, token: string, now = Date.now()): Promise<AuthData | null> {
  if (!isWellFormedAccessToken(token)) return null;
  const row = await db
    .prepare(
      `SELECT t.id, t.name, t.user_id, t.scopes, t.trip_range, t.expires_at, t.last_used_at, t.revoked_at, t.created_at,
              u.email AS u_email, u.status AS u_status
         FROM access_tokens t
         LEFT JOIN users u ON u.id = t.user_id
        WHERE t.token_hash = ?`,
    )
    .bind(await sha256Base64Url(token))
    .first<ResolveRow>();
  if (!row) return null;
  if (!isActive(row, now)) return null;
  if (row.u_email === null || row.u_status !== 'active') return null;

  if (row.last_used_at === null || row.last_used_at < now - LAST_USED_THROTTLE_MS) {
    try {
      await db.prepare('UPDATE access_tokens SET last_used_at = ? WHERE id = ?').bind(now, row.id).run();
    } catch { /* best-effort：寫不進去不影響驗證結果 */ }
  }

  return {
    email: row.u_email.trim().toLowerCase(),
    userId: row.user_id,
    isServiceToken: false,
    scopes: parseScopes(row.scopes),
    clientId: accessTokenClientId(row.id),
    isFirstPartyClient: false,
    clientFirstParty: null,
    delegated: { kind: 'access_token', credentialId: row.id, tripRange: parseTripRange(row.trip_range), name: row.name },
  };
}
