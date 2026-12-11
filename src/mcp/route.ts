/**
 * 公開 MCP：`/mcp`（ADR-0014、#1768）。
 *
 * - 官方 TypeScript SDK v2 的 createMcpHandler，stateless：每個請求建一個新的 McpServer，沒有 session。
 *   同時服務 2026-07-28（server/discover、per-request envelope）與 2025 年版（stateless initialize）；
 *   不支援舊的 HTTP+SSE（GET／DELETE 回 405）。
 * - 只接受存取權杖與 audience 是本服務的 MCP OAuth token（#113）。web／App 的 token、其他第三方 OAuth token、
 *   service token 一律 401：token 只給發給它的服務用（MCP 禁止 token passthrough）。
 * - Origin：全域 cors middleware 已處理（帶 Origin 但不在白名單 → 403；沒帶 Origin 的伺服器端請求放行）。
 * - `/mcp` 不在 `/api/*` 底下，沒有 legacyGates：api_logs 在這裡另外掛（#109）；companion 白名單與 body 編碼檢查
 *   由工具內部的 callHandler 以等效方式處理（見 call-handler.ts）。
 * - 限流：每張委派憑證每分鐘 60 次 tool call（見 rate-limit.ts）。
 */
import type { OpenAPIHono } from '@hono/zod-openapi';
import { createMcpHandler } from '@modelcontextprotocol/server';
import type { MiddlewareHandler } from 'hono';
import { AppError, errorResponse } from '../errors';
import type { AppEnv, Env } from '../env';
import { looksLikeAccessToken, resolveAccessToken } from '../lib/access-token';
import { resolveMcpOAuthToken } from '../lib/mcp-oauth-token';
import type { AuthData } from '../types';
import { recordSecurityEvent } from '../lib/security-events';
import { apiLogs } from '../middleware/api-logs';
import { hasTripScope } from '../lib/permissions';
import { CIMD_ALLOWED_SCOPES } from '../lib/oauth-server/cimd';
import { mcpConsentableScopes } from '../lib/oauth-server/mcp-consent';
import type { McpCallerContext } from './call-handler';
import { bearerChallenge, MCP_PATH, mcpResourceUrl, registerMcpDiscoveryRoutes } from './discovery';
import { mcpToolCallRateLimit } from './rate-limit';
import { createTriplineMcpServer, MCP_TOOL_SCOPES } from './server';

const MAX_TOKEN_LENGTH = 512;

const handler = createMcpHandler(createTriplineMcpServer, {
  legacy: 'stateless',
  onerror: (err) => console.error('[mcp]', err.message),
});

/** 401 帶 `resource_metadata`，標準 MCP client 依此找到授權伺服器（#112）；帶了 token 但無效時加 `error="invalid_token"`。 */
function unauthorized(env: Env, request: Request, tokenPresented: boolean): Response {
  const res = errorResponse(new AppError('AUTH_REQUIRED'));
  res.headers.set('WWW-Authenticate', bearerChallenge(env, request, tokenPresented ? 'invalid_token' : undefined));
  return res;
}

/**
 * `/mcp` 憑證的唯一解析入口：明文 → AuthData，無效回 null（呼叫端回 401）。`resource`＝本服務的 canonical resource。
 *
 * - 存取權杖（`tripline_pat_` 前綴）：resolveAccessToken。
 * - 其餘：MCP OAuth token（#113），resolveMcpOAuthToken 要求 token 的 audience（`aud`）等於 `resource`；
 *   web／App 的 token 沒有 `aud`，一律 null。
 * 兩者都在「每個請求」即時查表判定憑證狀態（#111「帳號停權或刪除時立即失效」）：
 * - 停權：JOIN users，`status !== 'active'` 或使用者不存在 → null。
 * - 刪帳號：存取權杖以外鍵 ON DELETE CASCADE 刪除；MCP OAuth token 在 oauth_models，erasure 的 OAUTH_MODELS_ERASE_SQL 依 user_id 清除。
 * 不可只靠簽發時的檢查或快取（例如 JWT 自驗而不查表），否則停權後仍可用到 token 到期。
 */
export async function resolveMcpCredential(db: D1Database, token: string, resource: string): Promise<AuthData | null> {
  if (looksLikeAccessToken(token)) return resolveAccessToken(db, token);
  return resolveMcpOAuthToken(db, token, resource);
}

/**
 * MCP OAuth client 重新走一次授權流程，「有可能」拿到 `scope` 嗎？是才對缺這個範圍的請求發 403 insufficient_scope
 * （MCP「Scope Challenge Handling」：client 收到後會帶著該範圍重新授權）。拿不到還發 challenge，client 會無限重新授權。
 *
 * CIMD client 可申請 CIMD_ALLOWED_SCOPES；申請了的存取範圍會出現在同意頁、預設勾選（#116），所以其中的存取範圍都拿得到。
 * 使用者若在同意頁取消勾選，下次呼叫會再收到 challenge，由使用者決定要不要給。
 */
export function mcpOAuthStepUpObtainable(scope: string): boolean {
  return mcpConsentableScopes(CIMD_ALLOWED_SCOPES).some((s) => s === scope);
}

/** 只認 `Authorization: Bearer <MCP 憑證>`；其餘（含沒帶、DPoP、web／App token）一律 401。 */
const mcpAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const header = c.req.header('Authorization');
  if (header === undefined) return unauthorized(c.env, c.req.raw, false);
  const token = /^Bearer[ \t]+(.+)$/i.exec(header)?.[1]?.trim();
  let auth = null;
  try {
    if (token && token.length <= MAX_TOKEN_LENGTH) auth = await resolveMcpCredential(c.env.DB, token, mcpResourceUrl(c.env, c.req.raw));
  } catch {
    auth = null; // fail closed
  }
  if (!auth) {
    await recordSecurityEvent(c.env, c.req.raw, { kind: 'auth_failure', reason: token ? 'invalid_token' : 'malformed_authorization' });
    return unauthorized(c.env, c.req.raw, !!token);
  }
  // MCP OAuth token 缺工具需要的範圍、且重新授權拿得到 → 403 insufficient_scope，讓 client 走 step-up 重新授權。
  // 重新授權也拿不到的範圍、以及存取權杖（不能 step-up，使用者要自己重建）維持由工具回錯誤。
  if (auth.delegated?.kind === 'mcp_oauth') {
    const required = MCP_TOOL_SCOPES[(await calledToolName(c.req.raw)) ?? ''];
    if (required && !hasTripScope(auth, required) && mcpOAuthStepUpObtainable(required)) {
      const res = errorResponse(new AppError('PERM_DENIED', `存取範圍不足：需要 ${required}`));
      res.headers.set('WWW-Authenticate', bearerChallenge(c.env, c.req.raw, 'insufficient_scope', [required]));
      return res;
    }
  }
  c.set('auth', auth);
  c.set('accessToken', token);
  return next();
};

const MAX_INSPECT_BYTES = 64 * 1024;

/**
 * 這個請求要呼叫的工具名稱（不是 tools/call 回 null）。2026-07-28 的 client 帶 `Mcp-Method`／`Mcp-Name` header；
 * 舊版 client 沒有，從 body（clone，不消耗原本的串流）判斷。
 */
async function calledToolName(request: Request): Promise<string | null> {
  if (request.method !== 'POST') return null;
  const method = request.headers.get('Mcp-Method');
  if (method !== null) return method === 'tools/call' ? request.headers.get('Mcp-Name') : null;
  try {
    const text = await request.clone().text();
    if (text.length > MAX_INSPECT_BYTES) return null;
    const msg = JSON.parse(text) as { method?: unknown; params?: { name?: unknown } };
    return msg?.method === 'tools/call' && typeof msg.params?.name === 'string' ? msg.params.name : null;
  } catch {
    return null;
  }
}

export function registerMcpRoute(app: OpenAPIHono<AppEnv>): void {
  registerMcpDiscoveryRoutes(app);
  // api_logs 最外層（連 401／429 也記；匿名 4xx 依 apiLogs 規則不記）
  app.all(MCP_PATH, apiLogs, mcpAuth, mcpToolCallRateLimit, (c) => {
    const auth = c.get('auth')!;
    const waitUntil = (p: Promise<unknown>) => {
      try {
        c.executionCtx.waitUntil(p);
      } catch {
        // 沒有 executionCtx（測試）：fire-and-forget
      }
    };
    const caller: McpCallerContext = { auth, env: c.env, request: c.req.raw, waitUntil };
    return handler.fetch(c.req.raw, {
      authInfo: { token: c.get('accessToken')!, clientId: auth.clientId!, scopes: auth.scopes ?? [], extra: { caller } },
    });
  });
}
