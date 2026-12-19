import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { runTool, type McpCallerContext } from '../../src/mcp/server';
import type { Env } from '../../src/env';

function caller(): McpCallerContext {
  return {
    auth: { email: 'u@test.com', userId: 'u1', isServiceToken: false, scopes: ['trips:read'], clientId: 'pat:abc', delegated: { kind: 'access_token', credentialId: 'abc', tripRange: { kind: 'all' } } },
    env: {} as Env,
    request: new Request('https://api.test/mcp', { method: 'POST' }),
    waitUntil: () => {},
  };
}

const ledger = { members: [{ id: 'm1', name: '阿明', email: 'a@test.com' }], expenses: [{ amount: 300 }, { amount: 500 }] };

const tool = (extra: Record<string, unknown>) => ({
  name: 'testLedgerTotal', title: 't', description: 'd', scope: 'trips:read' as const,
  input: z.object({ tripId: z.string() }),
  handler: async () => Response.json(ledger),
  call: (a: Record<string, unknown>) => ({ method: 'GET' as const, path: `/api/trips/${a.tripId}/ledger` }),
  ...extra,
});

describe('runTool 的衍生函式', () => {
  it('宣告 derive 時，輸出是 derive 拿 handler 回應與參數算出的結果', async () => {
    const derive = (data: unknown, args: Record<string, unknown>) => ({
      tripId: args.tripId,
      total: (data as typeof ledger).expenses.reduce((s, e) => s + e.amount, 0),
    });
    const res = await runTool(tool({ derive }) as never, caller(), { tripId: 't1' });
    expect(res.isError).toBeUndefined();
    expect(res.structuredContent).toEqual({ tripId: 't1', total: 800 });
    expect(JSON.parse(res.content[0]!.text)).toEqual({ tripId: 't1', total: 800 });
  });

  it('derive 回陣列時一樣包成 { items }', async () => {
    const res = await runTool(tool({ derive: (d: unknown) => (d as typeof ledger).expenses }) as never, caller(), { tripId: 't1' });
    expect(res.structuredContent).toEqual({ items: [{ amount: 300 }, { amount: 500 }] });
  });

  it('沒宣告 derive 時輸出就是 handler 回應', async () => {
    const res = await runTool(tool({}) as never, caller(), { tripId: 't1' });
    expect(res.structuredContent).toEqual(ledger);
  });

  it('handler 失敗時不呼叫 derive', async () => {
    let called = false;
    const res = await runTool(tool({
      handler: async () => Response.json({ error: { code: 'PERM_DENIED', message: '沒有權限' } }, { status: 403 }),
      derive: () => { called = true; return {}; },
    }) as never, caller(), { tripId: 't1' });
    expect(res.isError).toBe(true);
    expect(called).toBe(false);
  });
});
