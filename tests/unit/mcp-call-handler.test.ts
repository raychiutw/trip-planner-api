/**
 * 公開 MCP 轉呼叫 handler 的邊界（#109）：外部 `/mcp` 請求上的 header 不會帶進內部請求
 * （尤其 `X-Request-Scope: companion`），以 IP 為單位的 bucket 改以憑證為單位，handler 丟的 AppError 轉成錯誤回應。
 */
import { describe, it, expect } from 'vitest';
import { callHandler, type McpCallerContext } from '../../src/mcp/call-handler';
import { AppError } from '../../src/errors';
import type { LegacyContext } from '../../src/legacy';
import type { Env } from '../../src/env';

function caller(): McpCallerContext {
  return {
    auth: { email: 'u@test.com', userId: 'u1', isServiceToken: false, scopes: ['trips:write'], clientId: 'pat:abc', delegated: { kind: 'access_token', credentialId: 'abc', tripRange: { kind: 'all' } } },
    env: {} as Env,
    request: new Request('https://api.test/mcp', {
      method: 'POST',
      headers: { 'X-Request-Scope': 'companion', 'X-Tripline-Source': 'scheduler', Authorization: 'Bearer tripline_pat_x', 'CF-Connecting-IP': '1.2.3.4' },
    }),
    waitUntil: () => {},
  };
}

describe('callHandler', () => {
  it('內部請求不帶外部 header（companion、scheduler、Authorization），CF-Connecting-IP 換成憑證', async () => {
    let seen: LegacyContext | undefined;
    const res = await callHandler(async (c) => { seen = c; return new Response('{}'); }, caller(), { method: 'POST', path: '/api/requests', body: { tripId: 't', message: 'm' } });
    expect(res.status).toBe(200);
    const h = seen!.request.headers;
    expect(h.get('X-Request-Scope')).toBeNull();
    expect(h.get('X-Tripline-Source')).toBeNull();
    expect(h.get('Authorization')).toBeNull();
    expect(h.get('CF-Connecting-IP')).toBe('cred:abc');
    expect(h.get('content-type')).toBe('application/json');
    expect(await seen!.request.json()).toEqual({ tripId: 't', message: 'm' });
    expect(seen!.data).toEqual({ auth: caller().auth });
  });

  it('handler 丟出 AppError → 同形狀的錯誤回應', async () => {
    const res = await callHandler(async () => { throw new AppError('DATA_VALIDATION', 'x 不對'); }, caller(), { method: 'GET', path: '/api/x' });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: 'DATA_VALIDATION', detail: 'x 不對' } });
  });

  it('非預期例外 → SYS_INTERNAL，不帶內部訊息', async () => {
    const res = await callHandler(async () => { throw new Error('secret internals'); }, caller(), { method: 'GET', path: '/api/x' });
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('secret internals');
  });
});
