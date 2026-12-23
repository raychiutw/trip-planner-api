/**
 * 公開 MCP 的限流（#109、ADR-0014）：每張委派憑證每分鐘 60 次 tool call。
 *
 * - 以 `delegated.credentialId` 為單位，不以 IP：第三方從 Anthropic 等平台的共用 IP 來。
 * - 只計 `tools/call`；ping、server/discover、initialize、tools/list 等協定訊息不計。
 * - 超過回 HTTP 429＋`Retry-After`（tripline 風格的 SYS_RATE_LIMIT body），沿用 rate_limit_buckets。
 */
import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from '../env';
import { consumeUserBucket } from '../lib/rate-limit';

export const MCP_TOOL_CALL_LIMIT = { maxAttempts: 60, windowMs: 60_000, lockoutMs: 60_000 } as const;

/** 這個 JSON-RPC body 裡有幾個 tools/call（單一訊息或陣列）。解析失敗＝0，交給 SDK 回協定錯誤。 */
export async function countToolCalls(request: Request): Promise<number> {
  if (request.method !== 'POST') return 0;
  let body: unknown;
  try {
    body = await request.clone().json();
  } catch {
    return 0;
  }
  const messages = Array.isArray(body) ? body : [body];
  return messages.filter((m) => m !== null && typeof m === 'object' && (m as { method?: unknown }).method === 'tools/call').length;
}

export const mcpToolCallRateLimit: MiddlewareHandler<AppEnv> = async (c, next) => {
  const auth = c.get('auth');
  const credentialId = auth?.delegated?.credentialId;
  // mcpAuth 之後才會到這裡；沒有委派憑證代表接線錯誤，fail closed
  if (!credentialId) throw new Error('mcp: rate limit without delegated credential');
  const calls = await countToolCalls(c.req.raw);
  for (let i = 0; i < calls; i++) {
    const limited = await consumeUserBucket(c.env.DB, `mcp-tool:cred:${credentialId}`, MCP_TOOL_CALL_LIMIT);
    if (limited) return limited;
  }
  return next();
};
