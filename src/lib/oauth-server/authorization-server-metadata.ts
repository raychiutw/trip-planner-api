/**
 * 授權伺服器探索文件的單一真相（OIDC Discovery 與 RFC 8414 共用同一份內容，#112）。
 *
 * - OIDC Discovery：`{issuer}/.well-known/openid-configuration`（= `/api/oauth/.well-known/openid-configuration`）。
 * - RFC 8414 §3.1：issuer 有路徑時把 well-known 插在 host 與路徑之間 →
 *   `/.well-known/oauth-authorization-server/api/oauth`。MCP client 會先試這個（MCP 2026-07-28
 *   「Authorization Server Metadata Discovery」的優先順序第 1 項）。
 * 兩份內容相同、`issuer` 都等於 `getOidcIssuer()`（RFC 8414 §3.3、OIDC Discovery §4.3 都要求與組網址用的 issuer 完全相同）。
 *
 * 每個欄位都要與實際能力一致（研究報告 F1：舊文件漏了 client_credentials 與存取範圍）：
 * - grant_types：token endpoint 支援 authorization_code、refresh_token、client_credentials（src/routes/token.ts）。
 * - token_endpoint_auth_methods：confidential client 用 basic／post，public client 用 none（PKCE）。
 * - authorization_response_iss_parameter_supported：所有導回 client 的授權回應（含錯誤）都帶 `iss`（RFC 9207，見 oauth-redirect.ts）。
 * - dpop_signing_alg_values_supported：token endpoint 的 DPoP proof 只接受 ES256（src/lib/dpop.ts）。
 * - client_id_metadata_document_supported：由 `MCP_CIMD_ENABLED` 控制（#113 起 staging／production 都開，見 wrangler.toml）。
 *   同一個旗標也決定 /authorize、/token、/revoke 是否接受 CIMD client（cimd.ts），宣告與實際能力不會不一致。
 */
import type { Env } from '../../env';
import { ACCESS_SCOPES } from '../permissions';
import { getOidcIssuer } from '../utils';

/** RFC 8414 path insertion 後的探索文件路徑（issuer 路徑固定是 `/api/oauth`，見 getOidcIssuer）。 */
export const RFC8414_METADATA_PATH = '/.well-known/oauth-authorization-server/api/oauth';

const OIDC_SCOPES = ['openid', 'profile', 'email', 'offline_access'] as const;

export type AuthorizationServerMetadataEnv = Pick<Env, 'PUBLIC_ORIGIN' | 'ENVIRONMENT' | 'MCP_CIMD_ENABLED'>;

/** CIMD 是否已啟用（未設定＝關閉；wrangler.toml 設 `true`）。只認字串 `true`。 */
export function cimdEnabled(env: Pick<Env, 'MCP_CIMD_ENABLED'>): boolean {
  return env.MCP_CIMD_ENABLED === 'true';
}

export function buildAuthorizationServerMetadata(env: AuthorizationServerMetadataEnv, request: Request) {
  const base = getOidcIssuer(env, request);
  return {
    issuer: base,
    authorization_endpoint: `${base}/authorize`,
    token_endpoint: `${base}/token`,
    userinfo_endpoint: `${base}/userinfo`,
    jwks_uri: `${base}/.well-known/jwks.json`,
    revocation_endpoint: `${base}/revoke`,
    // 不做 DCR（MCP 2026-07-28 已 deprecated；ADR-0014）→ 不宣告 registration_endpoint
    scopes_supported: [...OIDC_SCOPES, ...ACCESS_SCOPES],
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token', 'client_credentials'],
    subject_types_supported: ['public'],
    id_token_signing_alg_values_supported: ['RS256'],
    token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'none'],
    revocation_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'none'],
    code_challenge_methods_supported: ['S256'],
    authorization_response_iss_parameter_supported: true,
    dpop_signing_alg_values_supported: ['ES256'],
    ...(cimdEnabled(env) ? { client_id_metadata_document_supported: true } : {}),
    claims_supported: ['sub', 'iss', 'aud', 'exp', 'iat', 'email', 'email_verified', 'name', 'picture'],
  };
}

export function authorizationServerMetadataResponse(env: AuthorizationServerMetadataEnv, request: Request): Response {
  return new Response(JSON.stringify(buildAuthorizationServerMetadata(env, request), null, 2), {
    headers: {
      'content-type': 'application/json; charset=utf-8',
      // 1h：內容會隨 MCP_CIMD_ENABLED 等設定改變，不宜快取 24h
      'cache-control': 'public, max-age=3600',
    },
  });
}
