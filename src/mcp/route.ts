/**
 * 公開 MCP：`/mcp`（ADR-0014、#1768）。
 *
 * - 官方 TypeScript SDK v2 的 createMcpHandler，stateless：每個請求建一個新的 McpServer，沒有 session。
 *   同時服務 2026-07-28（server/discover、per-request envelope）與 2025 年版（stateless initialize）；
 *   不支援舊的 HTTP+SSE（GET／DELETE 回 405）。
 * - 只接受存取權杖（之後 #1770／#1773 再加 MCP OAuth token）。web／App 的 token、第三方 OAuth token、
 *   service token 一律 401：token 只給發給它的服務用（MCP 禁止 token passthrough）。
 * - Origin：全域 cors middleware 已處理（帶 Origin 但不在白名單 → 403；沒帶 Origin 的伺服器端請求放行）。
 * - `/mcp` 不在 `/api/*` 底下，沒有 legacyGates（api_logs 由 #1770 補）。
 */
import type { OpenAPIHono } from '@hono/zod-openapi';
import { createMcpHandler } from '@modelcontextprotocol/server';
import type { MiddlewareHandler } from 'hono';
import { AppError, errorResponse } from '../errors';
import type { AppEnv, Env } from '../env';
import { resolveAccessToken } from '../lib/access-token';
import { recordSecurityEvent } from '../lib/security-events';
import { bearerChallenge, MCP_PATH, registerMcpDiscoveryRoutes } from './discovery';
import { createTriplineMcpServer, type McpCallerContext } from './server';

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

/** 只認 `Authorization: Bearer <存取權杖>`；其餘（含沒帶、DPoP、web／App token）一律 401。 */
const mcpAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const header = c.req.header('Authorization');
  if (header === undefined) return unauthorized(c.env, c.req.raw, false);
  const token = /^Bearer[ \t]+(.+)$/i.exec(header)?.[1]?.trim();
  let auth = null;
  try {
    if (token && token.length <= MAX_TOKEN_LENGTH) auth = await resolveAccessToken(c.env.DB, token);
  } catch {
    auth = null; // fail closed
  }
  if (!auth) {
    await recordSecurityEvent(c.env, c.req.raw, { kind: 'auth_failure', reason: token ? 'invalid_token' : 'malformed_authorization' });
    return unauthorized(c.env, c.req.raw, !!token);
  }
  c.set('auth', auth);
  c.set('accessToken', token);
  return next();
};

export function registerMcpRoute(app: OpenAPIHono<AppEnv>): void {
  registerMcpDiscoveryRoutes(app);
  app.all(MCP_PATH, mcpAuth, (c) => {
    const auth = c.get('auth')!;
    const caller: McpCallerContext = { auth, env: c.env, request: c.req.raw };
    return handler.fetch(c.req.raw, {
      authInfo: { token: c.get('accessToken')!, clientId: auth.clientId!, scopes: auth.scopes ?? [], extra: { caller } },
    });
  });
}
