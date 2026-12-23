import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createTestDb, disposeMiniflare } from './setup';
import { mockEnv, seedTrip, userIdFor } from './helpers';
import { sessionFor } from './account-session-helper';
import { createApi, type Api } from './http';

const OWNER = 'mcp-exp-owner@test.com';
const MEMBER = 'mcp-exp-member@test.com';
const VIEWER = 'mcp-exp-viewer@test.com';
const STRANGER = 'mcp-exp-stranger@test.com';
const TRIP = 'mcp-exp-trip';
const OTHER = 'mcp-exp-other';

const E1 = '00000000-0000-4000-8000-00000000e001';
const E2 = '00000000-0000-4000-8000-00000000e002';
const E3 = '00000000-0000-4000-8000-00000000e003';

let db: D1Database;
let api: Api;
let ownerMid: string;
let memberMid: string;

async function sessionOf(email: string): Promise<string> {
  return (await sessionFor(db, email, userIdFor(email))).bearer;
}

async function createToken(email: string, body: Record<string, unknown>): Promise<string> {
  const res = await api.request('POST', '/api/account/access-tokens', { bearer: await sessionOf(email), json: { name: 'tool', expiresInDays: 30, ...body } });
  expect(res.status).toBe(201);
  return (await res.json() as { token: string }).token;
}

async function connect(token: string): Promise<Client> {
  const client = new Client({ name: 'test-tool', version: '1.0.0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
  const transport = new StreamableHTTPClientTransport(new URL('https://test.com/mcp'), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
    fetch: (input, init) => api.fetch(new Request(input, init)),
  });
  await client.connect(transport);
  return client;
}

type ToolResult = Awaited<ReturnType<Client['callTool']>>;
const text = (r: ToolResult) => (r.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? '').join('');
const data = <T = Record<string, any>>(r: ToolResult) => r.structuredContent as T;

async function call(email: string, scopes: string[], name: string, args: Record<string, unknown>, tripRange?: unknown): Promise<ToolResult> {
  const client = await connect(await createToken(email, { scopes, ...(tripRange ? { tripRange } : {}) }));
  try {
    return await client.callTool({ name, arguments: args });
  } finally {
    await client.close();
  }
}

async function rest(method: string, url: string, json: unknown): Promise<void> {
  const res = await api.request(method, url, { as: OWNER, json });
  expect(res.status, await res.clone().text()).toBeLessThan(300);
}

beforeAll(async () => {
  db = await createTestDb();
  api = createApi({ env: mockEnv(db) });
  await seedTrip(db, { id: TRIP, owner: OWNER, published: 1 });
  await seedTrip(db, { id: OTHER, owner: OWNER, published: 0 });
  for (const [email, name] of [[MEMBER, '小美'], [VIEWER, '老王'], [STRANGER, '路人']] as const) {
    await db.prepare('INSERT OR IGNORE INTO users (id, email, display_name) VALUES (?, ?, ?)').bind(userIdFor(email), email, name).run();
  }
  await db.prepare("INSERT INTO trip_permissions (user_id, trip_id, role) VALUES (?, ?, 'member'), (?, ?, 'viewer')")
    .bind(userIdFor(MEMBER), TRIP, userIdFor(VIEWER), TRIP).run();
  await rest('PATCH', `/api/trips/${TRIP}/expense-settings`, { expectedVersion: 0, travelCurrencies: ['HKD'] });

  const ledger = await (await api.request('GET', `/api/trips/${TRIP}/ledger`, { as: OWNER })).json() as { members: Array<{ id: string; userId: string | null }> };
  ownerMid = ledger.members.find((m) => m.userId === userIdFor(OWNER))!.id;
  memberMid = ledger.members.find((m) => m.userId === userIdFor(MEMBER))!.id;

  await rest('PUT', `/api/trips/${TRIP}/expenses/${E1}`, {
    currency: 'HKD', amount: 10010, payerId: ownerMid, splitMethod: 'equal', splits: [{ memberId: ownerMid }, { memberId: memberMid }], title: '港式早餐', date: '2026-04-01',
  });
  await rest('PUT', `/api/trips/${TRIP}/expenses/${E2}`, {
    currency: 'HKD', amount: 5000, payerId: memberMid, splitMethod: 'exact', splits: [{ memberId: ownerMid, value: 1250 }, { memberId: memberMid, value: 3750 }], date: '2026-04-02',
  });
  await rest('PUT', `/api/trips/${TRIP}/expenses/${E3}`, {
    currency: 'TWD', amount: 900, payerId: memberMid, splitMethod: 'equal', splits: [{ memberId: ownerMid }, { memberId: memberMid }], date: '2026-04-03',
  });
});

afterAll(async () => {
  await disposeMiniflare();
});

describe('getExpenseLedger', () => {
  it('金額以十進位字串輸出，指定金額的分攤值也是，並附上用到的幣別與最小單位位數', async () => {
    const r = await call(OWNER, ['trips:read'], 'getExpenseLedger', { tripId: TRIP });
    expect(r.isError, text(r)).toBeFalsy();
    const body = data(r);
    expect(body.myMemberId).toBe(ownerMid);
    expect(body.canWrite).toBe(false);
    expect(body.expenses.map((e: any) => [e.id, e.currency, e.amount])).toEqual([[E1, 'HKD', '100.10'], [E2, 'HKD', '50.00'], [E3, 'TWD', '900']]);
    expect(body.expenses[1].splits).toEqual([{ memberId: ownerMid, value: '12.50' }, { memberId: memberMid, value: '37.50' }]);
    expect(body.expenses[0].splits).toEqual([{ memberId: ownerMid }, { memberId: memberMid }]);
    expect(body.currencies).toEqual([{ code: 'HKD', name: '港幣', decimals: 2 }, { code: 'TWD', name: '新台幣', decimals: 0 }]);
    expect(body.members.map((m: any) => m.name)).toEqual(['mcp-exp-owner', '小美', '老王']);
    expect(JSON.stringify(body)).not.toContain('@test.com');
  });
});

async function setSettlement(settlementCurrency: string | null, rates: Record<string, string>): Promise<void> {
  const current = await (await api.request('GET', `/api/trips/${TRIP}/expense-settings`, { as: OWNER })).json() as { version: number };
  await rest('PATCH', `/api/trips/${TRIP}/expense-settings`, { expectedVersion: current.version, settlementCurrency, rates });
}

describe('getExpenseSettlement', () => {
  it('依幣別各自結算，餘額與轉帳金額都是十進位字串', async () => {
    await setSettlement(null, {});
    const r = await call(OWNER, ['trips:read'], 'getExpenseSettlement', { tripId: TRIP });
    expect(r.isError, text(r)).toBeFalsy();
    const body = data(r);
    expect(body.settled).toBe(false);
    expect(body.combined).toBeNull();
    expect(body.missingRates).toEqual([]);
    expect(body.byCurrency.map((c: any) => c.currency)).toEqual(['HKD', 'TWD']);
    const [hkd, twd] = body.byCurrency;
    expect(hkd.balances[0]).toEqual({ memberId: ownerMid, paid: '100.10', owed: '62.55', sent: '0.00', received: '0.00', net: '37.55' });
    expect(hkd.transfers).toEqual([{ fromId: memberMid, toId: ownerMid, amount: '37.55' }]);
    expect(twd.transfers).toEqual([{ fromId: ownerMid, toId: memberMid, amount: '450' }]);
    expect(body.members.map((m: any) => [m.id, m.name])).toEqual([[ownerMid, 'mcp-exp-owner'], [memberMid, '小美'], [expect.any(String), '老王']]);
    expect(body.currencies).toEqual([{ code: 'HKD', name: '港幣', decimals: 2 }, { code: 'TWD', name: '新台幣', decimals: 0 }]);
  });

  it('有結算幣別與匯率時另外算出換算後的合併結算', async () => {
    await setSettlement('TWD', { HKD: '4.1' });
    const body = data(await call(OWNER, ['trips:read'], 'getExpenseSettlement', { tripId: TRIP }));
    expect(body.combined).toMatchObject({ currency: 'TWD', settled: false, transfers: [{ fromId: ownerMid, toId: memberMid, amount: '296' }] });
    expect(body.combined.balances.slice(0, 2)).toEqual([{ memberId: ownerMid, net: '-296' }, { memberId: memberMid, net: '296' }]);
  });

  it('結算幣別缺匯率時列出缺的幣別，不給合併結算', async () => {
    await setSettlement('TWD', {});
    const body = data(await call(OWNER, ['trips:read'], 'getExpenseSettlement', { tripId: TRIP }));
    expect(body.combined).toBeNull();
    expect(body.missingRates).toEqual(['HKD']);
  });
});

describe('還款計入整本帳與結算', () => {
  const R1 = '00000000-0000-4000-8000-00000000e101';
  const R2 = '00000000-0000-4000-8000-00000000e102';

  it('整本帳的還款金額是十進位字串；照建議轉帳記還款後全部結清', async () => {
    await setSettlement(null, {});
    await rest('PUT', `/api/trips/${TRIP}/repayments/${R1}`, { currency: 'HKD', amount: 3755, fromId: memberMid, toId: ownerMid, date: '2026-04-05' });
    await rest('PUT', `/api/trips/${TRIP}/repayments/${R2}`, { currency: 'TWD', amount: 450, fromId: ownerMid, toId: memberMid, date: '2026-04-06' });

    const ledger = data(await call(OWNER, ['trips:read'], 'getExpenseLedger', { tripId: TRIP }));
    expect(ledger.repayments.map((r: any) => [r.id, r.currency, r.amount, r.fromId, r.toId])).toEqual([
      [R1, 'HKD', '37.55', memberMid, ownerMid], [R2, 'TWD', '450', ownerMid, memberMid],
    ]);

    const body = data(await call(OWNER, ['trips:read'], 'getExpenseSettlement', { tripId: TRIP }));
    expect(body.settled).toBe(true);
    const [hkd, twd] = body.byCurrency;
    expect(hkd.balances[1]).toEqual({ memberId: memberMid, paid: '50.00', owed: '87.55', sent: '37.55', received: '0.00', net: '0.00' });
    expect(hkd.transfers).toEqual([]);
    expect(twd.transfers).toEqual([]);

    await rest('DELETE', `/api/trips/${TRIP}/repayments/${R1}?expectedVersion=1`, undefined);
    await rest('DELETE', `/api/trips/${TRIP}/repayments/${R2}?expectedVersion=1`, undefined);
  });
});

describe('權限：存取範圍與成員角色的交集', () => {
  const TOOLS = ['getExpenseLedger', 'getExpenseSettlement'];

  it('viewer 也是成員，讀得到', async () => {
    for (const name of TOOLS) {
      const r = await call(VIEWER, ['trips:read'], name, { tripId: TRIP });
      expect(r.isError, `${name} ${text(r)}`).toBeFalsy();
    }
  });

  it('已發布行程的非成員讀不到', async () => {
    for (const name of TOOLS) {
      const r = await call(STRANGER, ['trips:read'], name, { tripId: TRIP });
      expect(r.isError, name).toBe(true);
      expect(text(r), name).toContain('PERM_DENIED');
    }
  });

  it('行程範圍外的行程讀不到', async () => {
    for (const name of TOOLS) {
      const r = await call(OWNER, ['trips:read'], name, { tripId: TRIP }, { kind: 'selected', tripIds: [OTHER] });
      expect(r.isError, name).toBe(true);
    }
  });

  it('沒有 trips:read 讀不到', async () => {
    for (const name of TOOLS) {
      const r = await call(OWNER, ['favorites:read'], name, { tripId: TRIP });
      expect(r.isError, name).toBe(true);
      expect(text(r), name).toContain('trips:read');
    }
  });
});
