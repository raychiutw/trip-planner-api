/**
 * CIMD：OAuth Client ID Metadata Document（draft-ietf-oauth-client-id-metadata-document-00；MCP 2026-07-28
 * 「Client Registration」）。MCP client 以 metadata document 的 HTTPS 網址當 client_id，授權伺服器抓文件取得
 * client 名稱與回呼網址（#113、ADR-0014）。不做 DCR。
 *
 * client_id 網址（草案 §3）：https、有路徑（不是 `/`）、沒有 fragment、沒有帳密、沒有 `.`／`..` 路徑段；
 * 另外本站不收 query（草案 SHOULD NOT）與非預設 port。
 *
 * 抓文件的 SSRF 防護（草案 §6.5、MCP Security Considerations「Authorization Server Abuse Protection」）：
 * - 只抓 https、預設 port；主機必須是含 `.` 的網域名稱：IP 字面值（v4／v6）、`localhost`、`.localhost`、
 *   `.local`、`.internal`、`.home.arpa` 一律拒絕，不對外連線。
 * - 不跟隨轉址（`redirect: 'manual'`，3xx 視為失敗）：避免從公開網址被導進內網。
 * - 逾時 5 秒、內容上限 5 KiB（邊讀邊數，超過就中止）。
 * - Workers 本身連不到私有網段；wrangler.toml 另開 `global_fetch_strictly_public`，連同網域的 Worker 也走公開網路。
 *   DNS rebinding 由這兩層擋，程式內不另做 DNS 解析。
 * - 每個 IP 每分鐘最多實際對外抓 30 次（只計真的連線，快取命中不算），避免把授權端點當成對外請求的放大器。
 *
 * 文件驗證（草案 §4.1、MCP「For Authorization Servers」）：合法 JSON 物件；`client_id` 與網址完全相同；
 * `client_name`、`redirect_uris` 必填；不得含 `client_secret`／`client_secret_expires_at`；
 * `token_endpoint_auth_method` 只收 `none`（本站只支援 public client＋PKCE，不支援 private_key_jwt）；
 * `grant_types`／`response_types` 若有，必須含 authorization_code／code；回呼網址必須是 https，或 loopback 的 http。
 *
 * 快取：存在 `oauth_cimd_clients`，依 Cache-Control 的 max-age（上限 24 小時；沒給 5 分鐘；no-store／no-cache 視為 0，
 * 每次授權都重抓）。抓取失敗或文件無效一律不寫入（草案 §4.4），授權請求直接失敗（§4.3：SHOULD abort）。
 *
 * `/token`、`/revoke`（loadCimdClient 的 `purpose: 'token'`）：快取過期後重抓失敗，退回使用過期但曾驗證過的快取列，
 * 不讓 metadata 主機短暫故障砍掉已授權使用者的 refresh／撤銷；這兩個端點不用 redirect_uris，只需確認 client 曾通過驗證。
 * 它們的重抓也不計入上面與 `/authorize` 共用的每 IP 抓取配額（各自已有每 IP 的請求配額），避免同 IP 的授權流量擠掉 refresh。
 * `/authorize` 維持嚴格：必須有新鮮文件（回呼網址等內容以當下文件為準）。
 */
import { bumpRateLimit, checkRateLimit, clientIp } from '../rate-limit';
import { ACCESS_SCOPES } from '../permissions';
import type { ClientAppRow } from './validate-authorize-request';

/** CIMD client 能申請的存取範圍：六個存取範圍＋`offline_access`（官方 SDK 在 AS 宣告時會自動加上）。 */
export const CIMD_ALLOWED_SCOPES: readonly string[] = [...ACCESS_SCOPES, 'offline_access'];

const FETCH_TIMEOUT_MS = 5_000;
const MAX_DOCUMENT_BYTES = 5 * 1024;
const DEFAULT_TTL_MS = 5 * 60_000;
const MAX_TTL_MS = 24 * 60 * 60_000;
const FETCH_RATE_LIMIT = { maxAttempts: 30, windowMs: 60_000, lockoutMs: 60_000 };
const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa'];

export interface CimdClient {
  client_id: string;
  client_name: string;
  client_uri: string | null;
  logo_uri: string | null;
  redirect_uris: string[];
}

/** 是不是 CIMD 形式的 client_id（只看格式，不連線）。 */
export function isCimdClientId(clientId: string): boolean {
  return parseCimdUrl(clientId) !== null;
}

function hasDotSegment(pathname: string): boolean {
  return pathname.split('/').some((seg) => seg === '.' || seg === '..' || /^%2e(%2e)?$/i.test(seg) || /^\.%2e$|^%2e\.$/i.test(seg));
}

function parseCimdUrl(raw: string): URL | null {
  if (typeof raw !== 'string' || !raw.startsWith('https://') || raw.length > 2048) return null;
  // URL 解析會把 `.`／`..` 正規化掉，所以先看原字串
  const rawPath = raw.slice('https://'.length).replace(/^[^/?#]*/, '').split(/[?#]/)[0] ?? '';
  if (hasDotSegment(rawPath)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || raw.includes('#')) return null;
  if (url.search || raw.includes('?')) return null;
  if (url.pathname === '/' || url.pathname === '') return null;
  if (url.port !== '') return null;
  if (!isPublicHostname(url.hostname)) return null;
  return url;
}

/** 只接受含 `.` 的網域名稱；IP 字面值與內部用的名稱一律拒絕（SSRF）。 */
function isPublicHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (!host.includes('.')) return false; // localhost、單一標籤的內網名稱
  if (host.startsWith('[') || host.includes(':')) return false; // IPv6
  if (/^[0-9.]+$/.test(host)) return false; // IPv4（含 0x／十進位以外的寫法 URL 會先正規化成點分十進位）
  if (host === 'localhost' || BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) return false;
  return true;
}

/** 回呼網址：https，或 loopback（localhost、127.0.0.1、[::1]）的 http；不得含 fragment 與帳密。 */
export function isAcceptableRedirectUri(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.hash || raw.includes('#') || url.username || url.password) return false;
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && isLoopbackHost(url.hostname);
}

export function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

const isOptionalString = (v: unknown) => v === undefined || v === null || typeof v === 'string';

/** 驗證文件內容；通過回傳 CimdClient，否則回傳原因（只給稽核與測試用，不回給 client 細節）。 */
export function validateCimdDocument(url: string, doc: unknown): CimdClient | { error: string } {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { error: 'not_object' };
  const d = doc as Record<string, unknown>;
  if (d.client_id !== url) return { error: 'client_id_mismatch' };
  if (typeof d.client_name !== 'string' || d.client_name.trim() === '' || d.client_name.length > 200) return { error: 'client_name' };
  if ('client_secret' in d || 'client_secret_expires_at' in d) return { error: 'client_secret_present' };
  if (d.token_endpoint_auth_method !== undefined && d.token_endpoint_auth_method !== 'none') return { error: 'token_endpoint_auth_method' };
  if (d.grant_types !== undefined && !(Array.isArray(d.grant_types) && d.grant_types.includes('authorization_code'))) return { error: 'grant_types' };
  if (d.response_types !== undefined && !(Array.isArray(d.response_types) && d.response_types.includes('code'))) return { error: 'response_types' };
  if (!Array.isArray(d.redirect_uris) || d.redirect_uris.length === 0 || d.redirect_uris.length > 20) return { error: 'redirect_uris' };
  if (!d.redirect_uris.every((u) => typeof u === 'string' && isAcceptableRedirectUri(u))) return { error: 'redirect_uris' };
  if (!isOptionalString(d.client_uri) || !isOptionalString(d.logo_uri)) return { error: 'uri_fields' };
  return {
    client_id: url,
    client_name: d.client_name.trim(),
    client_uri: typeof d.client_uri === 'string' ? d.client_uri : null,
    logo_uri: typeof d.logo_uri === 'string' ? d.logo_uri : null,
    redirect_uris: d.redirect_uris as string[],
  };
}

/** Cache-Control → 快取毫秒數（0＝不快取）。 */
export function cacheTtlMs(cacheControl: string | null): number {
  if (!cacheControl) return DEFAULT_TTL_MS;
  const cc = cacheControl.toLowerCase();
  if (/(^|[,\s])(no-store|no-cache)\b/.test(cc)) return 0;
  const m = /(?:^|[,\s])max-age\s*=\s*"?(\d+)"?/.exec(cc);
  if (!m) return DEFAULT_TTL_MS;
  return Math.min(Number(m[1]) * 1000, MAX_TTL_MS);
}

async function readLimited(res: Response, limit: number): Promise<string | null> {
  const declared = Number(res.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > limit) return null;
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) { buf.set(c, offset); offset += c.byteLength; }
  return new TextDecoder().decode(buf);
}

export type CimdFetchResult = { ok: true; client: CimdClient; ttlMs: number } | { ok: false; reason: string };

/** 抓並驗證 metadata document（不碰資料庫）。網址不合格時不連線。 */
export async function fetchCimdDocument(clientId: string): Promise<CimdFetchResult> {
  const url = parseCimdUrl(clientId);
  if (!url) return { ok: false, reason: 'invalid_client_id' };
  let res: Response;
  try {
    res = await fetch(url.href, {
      method: 'GET',
      redirect: 'manual',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, reason: 'fetch_failed' };
  }
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => {});
    return { ok: false, reason: `http_${res.status}` };
  }
  let text: string | null;
  try {
    text = await readLimited(res, MAX_DOCUMENT_BYTES);
  } catch {
    return { ok: false, reason: 'fetch_failed' };
  }
  if (text === null) return { ok: false, reason: 'too_large' };
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'invalid_json' };
  }
  const validated = validateCimdDocument(clientId, doc);
  if ('error' in validated) return { ok: false, reason: validated.error };
  return { ok: true, client: validated, ttlMs: cacheTtlMs(res.headers.get('cache-control')) };
}

interface CimdRow {
  client_id: string;
  client_name: string;
  client_uri: string | null;
  logo_uri: string | null;
  redirect_uris: string;
  expires_at: number;
}

function rowToClient(row: CimdRow): CimdClient | null {
  try {
    const uris = JSON.parse(row.redirect_uris) as unknown;
    if (!Array.isArray(uris)) return null;
    return { client_id: row.client_id, client_name: row.client_name, client_uri: row.client_uri, logo_uri: row.logo_uri, redirect_uris: uris.filter((u): u is string => typeof u === 'string') };
  } catch {
    return null;
  }
}

/** 只讀快取（不管是否過期、不連線）：顯示用（已連結的應用、client-info）。 */
export async function readCachedCimdClient(db: D1Database, clientId: string): Promise<CimdClient | null> {
  const row = await db
    .prepare('SELECT client_id, client_name, client_uri, logo_uri, redirect_uris, expires_at FROM oauth_cimd_clients WHERE client_id = ?')
    .bind(clientId)
    .first<CimdRow>();
  return row ? rowToClient(row) : null;
}

/**
 * 取得 CIMD client：快取未過期就用快取，否則抓文件（通過才寫回快取）。失敗 → null。
 * - `purpose: 'authorize'`（預設）：`request` 有給時以來源 IP 限制實際對外抓取的次數；抓不到就失敗。
 * - `purpose: 'token'`（/token、/revoke）：不計每 IP 抓取配額；抓不到時退回過期但曾驗證過的快取列。
 */
export async function loadCimdClient(
  db: D1Database,
  clientId: string,
  opts: { request?: Request; now?: number; purpose?: 'authorize' | 'token' } = {},
): Promise<CimdClient | null> {
  if (!isCimdClientId(clientId)) return null;
  const now = opts.now ?? Date.now();
  const row = await db
    .prepare('SELECT client_id, client_name, client_uri, logo_uri, redirect_uris, expires_at FROM oauth_cimd_clients WHERE client_id = ?')
    .bind(clientId)
    .first<CimdRow>();
  const cached = row ? rowToClient(row) : null;
  if (cached && row!.expires_at > now) return cached;
  const forToken = opts.purpose === 'token';

  if (opts.request && !forToken) {
    const key = `cimd-fetch:ip:${clientIp(opts.request)}`;
    const check = await checkRateLimit(db, key, FETCH_RATE_LIMIT);
    if (!check.ok) return null;
    await bumpRateLimit(db, key, FETCH_RATE_LIMIT);
  }

  const fetched = await fetchCimdDocument(clientId);
  if (!fetched.ok) {
    console.warn('[cimd] metadata document rejected:', fetched.reason, forToken && cached ? '(using stale cache)' : '');
    return forToken ? cached : null;
  }
  const c = fetched.client;
  await db
    .prepare(
      `INSERT INTO oauth_cimd_clients (client_id, client_name, client_uri, logo_uri, redirect_uris, fetched_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(client_id) DO UPDATE SET client_name = excluded.client_name, client_uri = excluded.client_uri,
         logo_uri = excluded.logo_uri, redirect_uris = excluded.redirect_uris, fetched_at = excluded.fetched_at, expires_at = excluded.expires_at`,
    )
    .bind(c.client_id, c.client_name, c.client_uri, c.logo_uri, JSON.stringify(c.redirect_uris), now, now + fetched.ttlMs)
    .run();
  return c;
}

/** CIMD client → 授權驗證用的 ClientAppRow（public、active、可申請 CIMD_ALLOWED_SCOPES）。 */
export function cimdClientAppRow(c: CimdClient): ClientAppRow {
  return {
    client_id: c.client_id,
    client_type: 'public',
    app_name: c.client_name,
    redirect_uris: JSON.stringify(c.redirect_uris),
    allowed_scopes: JSON.stringify(CIMD_ALLOWED_SCOPES),
    status: 'active',
    kind: 'cimd',
  };
}
