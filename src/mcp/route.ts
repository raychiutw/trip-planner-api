/**
 * 公開 MCP：`/mcp`（ADR-0014、#1768）。
 *
 * - 官方 TypeScript SDK v2 的 createMcpHandler，stateless：每個請求建一個新的 McpServer，沒有 session。
 *   同時服務 2026-07-28（server/discover、per-request envelope）與 2025 年版（stateless initialize）；
 *   不支援舊的 HTTP+SSE（GET／DELETE 回 405）。
 * - 只接受存取權杖（之後 #1770／#1773 再加 MCP OAuth token）。web／App 的 token、第三方 OAuth token、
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
import type { AppEnv } from '../env';
import { resolveAccessToken } from '../lib/access-token';
import { recordSecurityEvent } from '../lib/security-events';
import { apiLogs } from '../middleware/api-logs';
import type { McpCallerContext } from './call-handler';
import { mcpToolCallRateLimit } from './rate-limit';
import { createTriplineMcpServer } from './server';

export const MCP_PATH = '/mcp';
const MAX_TOKEN_LENGTH = 512;

const handler = createMcpHandler(createTriplineMcpServer, {
  legacy: 'stateless',
  onerror: (err) => console.error('[mcp]', err.message),
});

function unauthorized(): Response {
  const res = errorResponse(new AppError('AUTH_REQUIRED'));
  res.headers.set('WWW-Authenticate', 'Bearer');
  return res;
}

/** 只認 `Authorization: Bearer <存取權杖>`；其餘（含沒帶、DPoP、web／App token）一律 401。 */
const mcpAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const header = c.req.header('Authorization');
  if (header === undefined) return unauthorized();
  const token = /^Bearer[ \t]+(.+)$/i.exec(header)?.[1]?.trim();
  let auth = null;
  try {
    if (token && token.length <= MAX_TOKEN_LENGTH) auth = await resolveAccessToken(c.env.DB, token);
  } catch {
    auth = null; // fail closed
  }
  if (!auth) {
    await recordSecurityEvent(c.env, c.req.raw, { kind: 'auth_failure', reason: token ? 'invalid_token' : 'malformed_authorization' });
    return unauthorized();
  }
  c.set('auth', auth);
  c.set('accessToken', token);
  return next();
};

export function registerMcpRoute(app: OpenAPIHono<AppEnv>): void {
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
