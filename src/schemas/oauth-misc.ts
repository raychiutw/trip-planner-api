/**
 * oauth-misc 路由組的 schema（OpenAPI 文件與契約測試共用）。
 * 這組是 OAuth wire 端點：部分錯誤是 RFC 6749 的扁平 `{ error, error_description }`，
 * 其餘（AppError 丟出的）是共用的巢狀 ApiError。兩種都依 handler 實際行為標註在各路由。
 */
import { z } from '@hono/zod-openapi';
import { ACCESS_SCOPES } from '../lib/permissions';
import { BIOMETRIC_BUTTON_HINTS, BIOMETRIC_HINTS, BIOMETRIC_INTENTS, THEMES } from '../lib/oauth-contract';

/** RFC 6749／7009 的扁平錯誤（oauthErrorResponse；revoke 的 429 也是同形狀）。 */
export const OauthMisc_OAuthError = z.object({
  error: z.string().openapi({ example: 'invalid_request' }),
  error_description: z.string(),
}).openapi('OauthMisc_OAuthError');

/** JWK（RFC 7517，RSA 公鑰）。 */
const OauthMisc_Jwk = z.object({
  kty: z.string().openapi({ example: 'RSA' }),
  use: z.string().openapi({ example: 'sig' }),
  kid: z.string(),
  alg: z.string().openapi({ example: 'RS256' }),
  n: z.string(),
  e: z.string(),
}).openapi('OauthMisc_Jwk');

/** JWK Set。未設定 OAUTH_SIGNING_PRIVATE_KEY 或金鑰格式錯誤時 keys 為空陣列（仍回 200）。 */
export const OauthMisc_JwkSet = z.object({ keys: z.array(OauthMisc_Jwk) }).openapi('OauthMisc_JwkSet');

/** OIDC Discovery（OpenID Provider Metadata）；registration_endpoint／end_session_endpoint 目前不輸出。 */
export const OauthMisc_OpenIdConfiguration = z.object({
  issuer: z.string(),
  authorization_endpoint: z.string(),
  token_endpoint: z.string(),
  userinfo_endpoint: z.string(),
  jwks_uri: z.string(),
  revocation_endpoint: z.string(),
  scopes_supported: z.array(z.string()),
  response_types_supported: z.array(z.string()),
  grant_types_supported: z.array(z.string()),
  subject_types_supported: z.array(z.string()),
  id_token_signing_alg_values_supported: z.array(z.string()),
  token_endpoint_auth_methods_supported: z.array(z.string()),
  revocation_endpoint_auth_methods_supported: z.array(z.string()),
  code_challenge_methods_supported: z.array(z.string()),
  authorization_response_iss_parameter_supported: z.boolean().openapi({ description: 'RFC 9207：導回 client 的授權回應（含錯誤）都帶 iss' }),
  dpop_signing_alg_values_supported: z.array(z.string()),
  client_id_metadata_document_supported: z.literal(true).optional().openapi({ description: 'CIMD；只在 MCP_CIMD_ENABLED=true 時出現' }),
  claims_supported: z.array(z.string()),
}).openapi('OauthMisc_OpenIdConfiguration');

/** GET /authorize 的 query（缺少或不合法時由 handler 回 400 或 302 error，文件不在執行期驗證）。 */
export const OauthMisc_AuthorizeQuery = z.object({
  response_type: z.string().optional().openapi({ example: 'code' }),
  client_id: z.string().optional(),
  redirect_uri: z.string().optional(),
  scope: z.string().optional(),
  state: z.string().optional(),
  code_challenge: z.string().optional(),
  code_challenge_method: z.string().optional().openapi({ example: 'S256' }),
  prompt: z.string().optional().openapi({ description: 'OIDC prompt（none／login／consent／select_account；其他值回 invalid_request）。consent 強制重新同意；login 不再觸發重新驗證（已移除），與沒帶相同' }),
  biometric_hint: z.enum(BIOMETRIC_HINTS).optional().openapi({ description: 'App 發起授權時帶；其他值當作沒帶' }),
  theme: z.enum(THEMES).optional().openapi({ description: 'App 目前顯示的明暗；light／dark 會原樣帶進 web 授權頁網址，其他值或重複參數當作沒帶' }),
  resource: z.string().optional().openapi({ description: 'RFC 8707。CIMD client（client_id 是 metadata document 網址）必帶，值必須是公開 MCP 的網址（`${PUBLIC_ORIGIN}/mcp`），否則導回 error=invalid_target；預先註冊的 client 帶了一律忽略（核發的 token 不帶 audience，不能用在 /mcp）' }),
});

export const OauthMisc_AuthRequestInfo = z.object({
  client: z.object({
    client_id: z.string(),
    app_name: z.string(),
    kind: z.enum(['registered', 'mcp_oauth']).openapi({ description: 'registered＝client_apps 預先註冊；mcp_oauth＝CIMD client（名稱取自 client 自架的 metadata document，未經本站審核）' }),
  }),
  scopes: z.array(z.string()).openapi({ description: 'MCP OAuth（CIMD client）：同意頁可勾選、也是預設勾選的存取範圍（client 申請的存取範圍，加上必勾的 trips:read；不含 offline_access）。其餘 client：同意後核發的範圍' }),
  redirect_host: z.string().openapi({ description: '回呼網址的 host（含 port）；MCP 規範要求同意頁清楚顯示' }),
  localhost_redirect: z.boolean().openapi({ description: '回呼網址是 localhost／127.0.0.1／[::1]；為 true 時同意頁應加警示（CIMD 無法防 localhost 冒名）' }),
  mcp: z.object({
    resource: z.string().openapi({ description: '綁定的 resource（token 只能用在這個網址）' }),
    requested_scopes: z.array(z.string()).openapi({ description: 'client 原本申請的範圍（照 client 的順序，不含 offline_access）' }),
    trip_range: z.object({ kind: z.literal('all') }).openapi({ description: '行程範圍的預設值（全部）；使用者可在同意頁改成指定行程' }),
  }).optional().openapi({ description: '只有 CIMD client（MCP OAuth）有' }),
  needs_consent: z.boolean(),
  expires_at: z.string().openapi({ description: 'ISO 8601' }),
  from_app: z.boolean().openapi({ description: 'App 以 biometric_hint 發起的授權為 true；舊版 App 與一般請求為 false' }),
  biometric_hint: z.enum(BIOMETRIC_BUTTON_HINTS).nullable().openapi({ description: '按鈕名稱提示；generic、未帶、未知值皆為 null' }),
}).openapi('OauthMisc_AuthRequestInfo');

export const OauthMisc_AuthRequestIntentBody = z.object({
  intent: z.enum(BIOMETRIC_INTENTS).nullable().openapi({ description: 'null 清除意圖' }),
});

const OauthMisc_ApproveScope = z.enum(ACCESS_SCOPES);

/** approve 的 body（#116）：只有 MCP OAuth（CIMD client）的授權請求能帶勾選；整個 body 可省略。 */
export const OauthMisc_AuthRequestApproveBody = z.object({
  scopes: z.array(OauthMisc_ApproveScope).min(1).optional()
    .openapi({ description: '使用者勾選的存取範圍：必須在 GET 回的 scopes（可勾選範圍）內，且必須包含 trips:read；沒帶＝只核發 trips:read' }),
  trip_range: z.union([
    z.object({ kind: z.literal('all') }),
    z.object({ kind: z.literal('selected'), tripIds: z.array(z.string().min(1).max(100)).min(1).max(50) }),
  ]).optional().openapi({ description: '行程範圍：全部（每次請求即時判定），或指定行程（1–50 個，必須是自己目前所屬的行程）；沒帶＝全部' }),
}).openapi('OauthMisc_AuthRequestApproveBody');

/** approve／deny 的結果：一律是 server 端存的已驗證 redirect_uri 加上 code 或 error 參數。 */
export const OauthMisc_RedirectTo = z.object({ redirect_to: z.string() }).openapi('OauthMisc_RedirectTo');

/** 注意 snake_case（rawJson，不經 camelCase 轉換）。 */
export const OauthMisc_ClientInfo = z.object({
  app_name: z.string(),
  app_description: z.string().nullable(),
  app_logo_url: z.string().nullable(),
  homepage_url: z.string().nullable(),
}).openapi('OauthMisc_ClientInfo');

export const OauthMisc_ClientInfoQuery = z.object({ client_id: z.string() });

/** downscope 與 mint-restricted 的回應相同。 */
export const OauthMisc_RestrictedToken = z.object({
  access_token: z.string(),
  token_type: z.string().openapi({ example: 'Bearer' }),
  expires_in: z.number().int(),
  restrict_trip: z.string(),
}).openapi('OauthMisc_RestrictedToken');

/** handler 同時接受 form 與 JSON，文件以 JSON 描述。 */
export const OauthMisc_DownscopeBody = z.object({ trip_id: z.string() });
export const OauthMisc_MintRestrictedBody = z.object({ request_id: z.union([z.string(), z.number()]) });

/** RFC 7009；handler 同時接受 form 與 JSON，文件以 JSON 描述。 */
export const OauthMisc_RevokeBody = z.object({
  token: z.string(),
  token_type_hint: z.enum(['access_token', 'refresh_token']).optional(),
  client_id: z.string().optional().openapi({ description: '也可改用 HTTP Basic 帶 client 認證' }),
  client_secret: z.string().optional(),
});

/** 注意 camelCase（與其他 oauth 端點的 snake_case 不一致，照現況）。 */
export const OauthMisc_UserInfo = z.object({
  id: z.string(),
  email: z.string(),
  emailVerified: z.boolean(),
  displayName: z.string().nullable(),
  avatarUrl: z.string().nullable(),
  createdAt: z.string(),
}).openapi('OauthMisc_UserInfo');
