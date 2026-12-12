/**
 * MCP OAuth 同意（#116、raychiutw/trip-planner#1775）：使用者在同意頁勾選存取範圍與行程範圍，核發時只帶勾選的。
 *
 * 規則：
 * - 可勾選的範圍＝client 申請的存取範圍（不含 offline_access 等非存取範圍）＋ `trips:read`。
 *   `trips:read` 一律可勾且必須勾（MCP 至少要能讀）；沒申請也算可勾，這樣 step-up 只帶單一範圍重新授權時仍能批准。
 * - 同意頁預設勾選＝全部可勾選的範圍（owner 決定：照 client 要求預設勾選，使用者可取消）。
 * - 指定行程必須是使用者目前所屬的行程（與存取權杖相同的建立檢查）。
 * - approve 沒帶 body（舊版 web）→ 維持 #113 行為：只核發 `trips:read`、行程範圍全部。
 */
import { AppError } from '../../errors';
import { tripsAllBelongToUser } from '../access-token';
import { MCP_DEFAULT_TRIP_RANGE } from '../mcp-oauth-token';
import { ACCESS_SCOPES, type AccessScope } from '../permissions';
import type { TripRange } from '../../types';

/** MCP 一定要有的範圍：沒勾就不能批准。 */
export const MCP_REQUIRED_SCOPE: AccessScope = 'trips:read';
/**
 * MCP OAuth 的預設範圍：/authorize 沒帶 scope 時當作申請的範圍、授權請求存的基本範圍，
 * 以及 approve 沒帶勾選（舊版 web，#113 的相容行為）時核發的範圍。
 */
export const MCP_DEFAULT_SCOPES: readonly AccessScope[] = [MCP_REQUIRED_SCOPE];

const isAccessScope = (s: string): s is AccessScope => (ACCESS_SCOPES as readonly string[]).includes(s);

/** 同意頁可勾選（也是預設勾選）的範圍，依 ACCESS_SCOPES 的順序。 */
export function mcpConsentableScopes(requested: readonly string[]): AccessScope[] {
  const set = new Set<string>([...requested.filter(isAccessScope), MCP_REQUIRED_SCOPE]);
  return ACCESS_SCOPES.filter((s) => set.has(s));
}

/** approve 的勾選（body 由 handler 依 OauthMisc_AuthRequestApproveBody 驗過形狀）。 */
export interface McpApproveInput {
  scopes?: AccessScope[];
  trip_range?: TripRange;
}

export interface McpGrant {
  scopes: AccessScope[];
  tripRange: TripRange;
}

const invalid = (field: string, why: string) => new AppError('DATA_VALIDATION', `欄位不正確：${field}（${why}）`);

/**
 * 依使用者的勾選決定核發內容。不合規則一律 400 DATA_VALIDATION（呼叫端在消耗授權請求之前呼叫，失敗時請求仍可重送）。
 */
export async function resolveMcpGrant(
  db: D1Database,
  userId: string,
  requestedScopes: readonly string[],
  input: McpApproveInput | undefined,
): Promise<McpGrant> {
  const consentable = mcpConsentableScopes(requestedScopes);
  const scopes = input?.scopes ? ACCESS_SCOPES.filter((s) => input.scopes!.includes(s)) : [...MCP_DEFAULT_SCOPES];
  const notAllowed = scopes.filter((s) => !consentable.includes(s));
  if (notAllowed.length > 0) throw invalid('scopes', `client 未申請：${notAllowed.join(', ')}`);
  if (!scopes.includes(MCP_REQUIRED_SCOPE)) throw invalid('scopes', `必須包含 ${MCP_REQUIRED_SCOPE}`);

  const range = input?.trip_range ?? MCP_DEFAULT_TRIP_RANGE;
  if (range.kind === 'all') return { scopes, tripRange: MCP_DEFAULT_TRIP_RANGE };
  const tripIds = [...new Set(range.tripIds)];
  if (!(await tripsAllBelongToUser(db, userId, tripIds))) throw invalid('trip_range.tripIds', '必須是自己所屬的行程');
  return { scopes, tripRange: { kind: 'selected', tripIds } };
}
