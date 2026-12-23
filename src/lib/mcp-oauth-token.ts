/**
 * MCP OAuth token（#113、ADR-0014）：CIMD client 經授權碼＋PKCE 拿到、只能用在公開 MCP（`/mcp`）的 token。
 *
 * 存放：沿用 `oauth_models` 的 AccessToken／RefreshToken（同一套輪替、reuse 偵測、grantId 連坐撤銷），
 * payload 多兩個欄位：
 *   - `aud`：綁定的 resource（＝簽發當下的 mcpResourceUrl()）。有 `aud` 的 token 就是 MCP OAuth token。
 *   - `trip_range`：行程範圍（#113 一律 `{ kind: 'all' }`；勾選在 raychiutw/trip-planner#1775）。
 *
 * audience 判斷（RFC 8707、MCP「Token Handling」）只有兩處：
 *   - `/mcp`：resolveMcpOAuthToken 要求 `aud` 等於本服務的 canonical resource（src/mcp/route.ts 的 resolveMcpCredential）。
 *   - `/api/*`：bearerAuth 遇到帶 `aud` 的 token 一律 401（src/auth.ts）。web／App 的 token 沒有 `aud`，打 `/mcp` 一律 401。
 *
 * 每個請求即時查表（#111）：撤銷（刪列）、過期、使用者停權或刪除（erasure 依 user_id 清 oauth_models）都立即失效。
 */
import type { AuthData, TripRange } from '../types';
import { hashedTokenId } from './oauth-token-id';
import { ACCESS_SCOPES } from './permissions';

/** access token 1 小時（MCP Security Considerations：SHOULD 短效）。 */
export const MCP_ACCESS_TOKEN_TTL_SEC = 60 * 60;
/** refresh token 閒置 90 天失效：每次使用都換新一張、重新起算 90 天。 */
export const MCP_REFRESH_TOKEN_IDLE_SEC = 90 * 24 * 60 * 60;
/** 行程範圍預設：全部（每次請求依當下的成員角色判定）。 */
export const MCP_DEFAULT_TRIP_RANGE: TripRange = { kind: 'all' };

/** 壞掉的行程範圍視為「指定 0 個行程」（fail closed），不會變成「全部行程」。 */
export function parseTripRange(v: unknown): TripRange {
  const r = v as { kind?: unknown; tripIds?: unknown } | null | undefined;
  if (r?.kind === 'all') return { kind: 'all' };
  if (r?.kind === 'selected' && Array.isArray(r.tripIds)) {
    return { kind: 'selected', tripIds: r.tripIds.filter((t): t is string => typeof t === 'string') };
  }
  return { kind: 'selected', tripIds: [] };
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

interface Row { payload: string; expires_at: number; u_email: string | null; u_status: string | null; app_name: string | null; cimd_name: string | null }

/**
 * MCP OAuth token 的解析入口：明文 → AuthData（`delegated.kind: 'mcp_oauth'`），無效回 null。
 * 查無、過期、audience 不是 `resource`、綁 DPoP（/mcp 只收 Bearer）、使用者不存在或停權 → null。
 */
export async function resolveMcpOAuthToken(db: D1Database, token: string, resource: string, now = Date.now()): Promise<AuthData | null> {
  // #114：表裡只有 h1: 雜湊；儲存值形狀（h1:…）的輸入直接當無效。
  const tokenId = await hashedTokenId(token);
  if (tokenId === null) return null;
  const row = await db
    .prepare(
      `SELECT m.payload, m.expires_at, u.email AS u_email, u.status AS u_status,
              ca.app_name AS app_name, cc.client_name AS cimd_name
         FROM oauth_models m
         LEFT JOIN users u ON u.id = json_extract(m.payload, '$.user_id')
         LEFT JOIN client_apps ca ON ca.client_id = json_extract(m.payload, '$.client_id')
         LEFT JOIN oauth_cimd_clients cc ON cc.client_id = json_extract(m.payload, '$.client_id')
        WHERE m.name = 'AccessToken' AND m.id = ?`,
    )
    .bind(tokenId)
    .first<Row>();
  if (!row || row.expires_at < now) return null;
  let p: Record<string, unknown>;
  try {
    p = JSON.parse(row.payload) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (p.aud !== resource) return null;
  if (p.cnf !== undefined) return null;
  if (typeof p.client_id !== 'string' || typeof p.user_id !== 'string' || typeof p.grantId !== 'string') return null;
  if (row.u_email === null || row.u_status !== 'active') return null;
  const scopes = Array.isArray(p.scopes)
    ? p.scopes.filter((s): s is string => typeof s === 'string' && (ACCESS_SCOPES as readonly string[]).includes(s))
    : [];
  return {
    email: row.u_email.trim().toLowerCase(),
    userId: p.user_id,
    isServiceToken: false,
    scopes,
    clientId: p.client_id,
    grantId: p.grantId,
    clientFirstParty: null,
    delegated: { kind: 'mcp_oauth', credentialId: p.grantId, tripRange: parseTripRange(p.trip_range), name: row.app_name ?? row.cimd_name ?? hostOf(p.client_id) },
  };
}
