/**
 * 公開 MCP 的 OAuth 探索（#112、ADR-0014）：Protected Resource Metadata（RFC 9728）。
 *
 * - canonical resource＝`${PUBLIC_ORIGIN}/mcp`（MCP 2026-07-28「Canonical Server URI」：不帶 fragment、不帶結尾 `/`）。
 *   第三方設定裡填的就是這個網址；換網域時所有第三方設定都要改（ADR-0014）。
 * - PRM 掛在 path 形式的 well-known（RFC 9728 §3.1：`/.well-known/oauth-protected-resource` 插在 MCP 路徑前）。
 *   不掛根目錄的 `/.well-known/oauth-protected-resource`：RFC 9728 §3.3 要求文件的 `resource` 與用來組 well-known
 *   網址的資源識別碼完全相同，根目錄對應的是整個 origin，不是 `/mcp`。401 已經帶 `resource_metadata`，client 不必猜。
 * - `scopes_supported` 只列基本功能需要的最小集合（MCP「Scope Selection Strategy」），其餘範圍之後以 step-up 取得；
 *   不放 `offline_access`（MCP「Refresh Tokens」：refresh token 不是資源需求）。完整的存取範圍清單在授權伺服器探索文件。
 */
import type { OpenAPIHono } from '@hono/zod-openapi';
import type { AppEnv, Env } from '../env';
import { DEFAULT_ACCESS_SCOPES } from '../lib/access-token';
import { getOidcIssuer, getPublicOrigin } from '../lib/utils';

export const MCP_PATH = '/mcp';
export const PROTECTED_RESOURCE_METADATA_PATH = `/.well-known/oauth-protected-resource${MCP_PATH}`;

/** 呼叫公開 MCP 基本功能需要的存取範圍（401 的 `scope` 與 PRM 的 `scopes_supported` 共用）。 */
export const MCP_BASELINE_SCOPES: readonly string[] = DEFAULT_ACCESS_SCOPES;

type OriginEnv = Pick<Env, 'PUBLIC_ORIGIN' | 'ENVIRONMENT'>;

/** 公開 MCP 的 canonical resource URI（RFC 8707／RFC 9728 的 `resource`）。 */
export function mcpResourceUrl(env: OriginEnv, request: Request): string {
  return `${getPublicOrigin(env, request)}${MCP_PATH}`;
}

export function protectedResourceMetadataUrl(env: OriginEnv, request: Request): string {
  return `${getPublicOrigin(env, request)}${PROTECTED_RESOURCE_METADATA_PATH}`;
}

export function buildProtectedResourceMetadata(env: OriginEnv, request: Request) {
  return {
    resource: mcpResourceUrl(env, request),
    // Claude 只用第一個；授權伺服器就是自建的 D1 授權伺服器（ADR-0002、ADR-0014）
    authorization_servers: [getOidcIssuer(env, request)],
    scopes_supported: [...MCP_BASELINE_SCOPES],
    bearer_methods_supported: ['header'],
    resource_name: 'Tripline',
  };
}

/**
 * RFC 6750 §3 的 challenge：帶 `resource_metadata`（RFC 9728 §5.1）與 `scope`。
 * 401 用基本功能需要的範圍；403 `insufficient_scope` 帶這次操作需要的範圍（MCP「Runtime Insufficient Scope Errors」）。
 */
export function bearerChallenge(
  env: OriginEnv,
  request: Request,
  error?: 'invalid_token' | 'insufficient_scope',
  scopes: readonly string[] = MCP_BASELINE_SCOPES,
): string {
  const params = [`resource_metadata="${protectedResourceMetadataUrl(env, request)}"`, `scope="${scopes.join(' ')}"`];
  if (error) params.unshift(`error="${error}"`);
  return `Bearer ${params.join(', ')}`;
}

export function registerMcpDiscoveryRoutes(app: OpenAPIHono<AppEnv>): void {
  app.get(PROTECTED_RESOURCE_METADATA_PATH, (c) =>
    c.json(buildProtectedResourceMetadata(c.env, c.req.raw), 200, { 'Cache-Control': 'public, max-age=3600' }));
}
