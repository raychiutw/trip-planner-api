import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createTestDb, disposeMiniflare } from './setup';
import { mockEnv, seedTrip, userIdFor } from './helpers';
import { sessionFor } from './account-session-helper';
import { createApi, type Api } from './http';

const OWNER = 'mcp-expw-owner@test.com';
const MEMBER = 'mcp-expw-member@test.com';
const VIEWER = 'mcp-expw-viewer@test.com';
const TRIP = 'mcp-expw-trip';

let db: D1Database;
let api: Api;
let ownerMid: string;
let memberMid: string;
let seq = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;

async function sessionOf(email: string): Promise<string> {
  return (await sessionFor(db, email, userIdFor(email))).bearer;
}

async function createToken(email: string, body: Record<string, unknown>): Promise<string> {
  const res = await api.request('POST', '/api/account/access-tokens', { bearer: await sessionOf(email), json: { name: 'expense-bot', expiresInDays: 30, ...body } });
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

const tokens = new Map<string, Promise<string>>();
function tokenFor(email: string, scopes: string[]): Promise<string> {
  const key = `${email} ${scopes.join(',')}`;
  if (!tokens.has(key)) tokens.set(key, createToken(email, { scopes }));
  return tokens.get(key)!;
}

async function call(email: string, scopes: string[], name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const client = await connect(await tokenFor(email, scopes));
  try {
    return await client.callTool({ name, arguments: args });
  } finally {
    await client.close();
  }
}

const WRITE = ['trips:read', 'trips:write'];

async function ok(email: string, scopes: string[], name: string, args: Record<string, unknown>): Promise<Record<string, any>> {
  const r = await call(email, scopes, name, args);
  expect(r.isError, `${name} ${text(r)}`).toBeFalsy();
  return data(r);
}

async function restLedger(): Promise<Record<string, any>> {
  return (await api.request('GET', `/api/trips/${TRIP}/ledger`, { as: OWNER })).json() as Promise<Record<string, any>>;
}

beforeAll(async () => {
  db = await createTestDb();
  api = createApi({ env: mockEnv(db) });
  await seedTrip(db, { id: TRIP, owner: OWNER, published: 1 });
  for (const [email, name] of [[MEMBER, '小美'], [VIEWER, '老王']] as const) {
    await db.prepare('INSERT OR IGNORE INTO users (id, email, display_name) VALUES (?, ?, ?)').bind(userIdFor(email), email, name).run();
  }
  await db.prepare("INSERT INTO trip_permissions (user_id, trip_id, role) VALUES (?, ?, 'member'), (?, ?, 'viewer')")
    .bind(userIdFor(MEMBER), TRIP, userIdFor(VIEWER), TRIP).run();
  const res = await api.request('PATCH', `/api/trips/${TRIP}/expense-settings`, { as: OWNER, json: { expectedVersion: 0, travelCurrencies: ['HKD', 'JPY'] } });
  expect(res.status).toBe(200);
  const ledger = await restLedger();
  ownerMid = ledger.members.find((m: any) => m.userId === userIdFor(OWNER)).id;
  memberMid = ledger.members.find((m: any) => m.userId === userIdFor(MEMBER)).id;
});

afterAll(async () => {
  await disposeMiniflare();
});

describe('addExpense', () => {
  it('金額與指定金額的分攤值用十進位字串輸入，存成最小單位，回傳十進位字串並標示 Bot 來源', async () => {
    const id = uuid();
    const body = await ok(OWNER, WRITE, 'addExpense', {
      tripId: TRIP, date: '2027-03-01', expenseId: id, currency: 'HKD', amount: '100.5', payerId: ownerMid, splitMethod: 'exact',
      splits: [{ memberId: ownerMid, value: '60.25' }, { memberId: memberMid, value: '40.25' }], title: '燒臘',
    });
    expect(body).toMatchObject({ id, currency: 'HKD', amount: '100.50', splits: [{ memberId: ownerMid, value: '60.25' }, { memberId: memberMid, value: '40.25' }] });
    expect(body.createdByBot).toMatchObject({ name: 'expense-bot' });
    expect(body.updatedByBot).toMatchObject({ name: 'expense-bot' });
    const stored = (await restLedger()).expenses.find((e: any) => e.id === id);
    expect(stored).toMatchObject({ amount: 10050, splits: [{ memberId: ownerMid, value: 6025 }, { memberId: memberMid, value: 4025 }] });
  });
});

describe('分攤值 value 一律是字串', () => {
  it('百分比與份數用字串輸入，存成萬分比與整數，整本帳也以字串輸出', async () => {
    const pid = uuid();
    const sid = uuid();
    const p = await ok(OWNER, WRITE, 'addExpense', {
      tripId: TRIP, date: '2027-03-01', expenseId: pid, currency: 'JPY', amount: '3000', payerId: ownerMid, splitMethod: 'percent',
      splits: [{ memberId: ownerMid, value: '66.67' }, { memberId: memberMid, value: '33.33' }],
    });
    expect(p.splits).toEqual([{ memberId: ownerMid, value: '66.67' }, { memberId: memberMid, value: '33.33' }]);
    const s = await ok(OWNER, WRITE, 'addExpense', {
      tripId: TRIP, date: '2027-03-01', expenseId: sid, currency: 'JPY', amount: '3000', payerId: ownerMid, splitMethod: 'shares',
      splits: [{ memberId: ownerMid, value: '2' }, { memberId: memberMid, value: '1' }],
    });
    expect(s.splits).toEqual([{ memberId: ownerMid, value: '2' }, { memberId: memberMid, value: '1' }]);

    const stored = (await restLedger()).expenses;
    expect(stored.find((e: any) => e.id === pid).splits).toEqual([{ memberId: ownerMid, value: 6667 }, { memberId: memberMid, value: 3333 }]);
    expect(stored.find((e: any) => e.id === sid).splits).toEqual([{ memberId: ownerMid, value: 2 }, { memberId: memberMid, value: 1 }]);

    const ledger = await ok(OWNER, ['trips:read'], 'getExpenseLedger', { tripId: TRIP });
    expect(ledger.expenses.find((e: any) => e.id === pid).splits).toEqual([{ memberId: ownerMid, value: '66.67' }, { memberId: memberMid, value: '33.33' }]);
    expect(ledger.expenses.find((e: any) => e.id === sid).splits).toEqual([{ memberId: ownerMid, value: '2' }, { memberId: memberMid, value: '1' }]);
  });

  it('整數百分比輸出時不補小數', async () => {
    const id = uuid();
    const body = await ok(OWNER, WRITE, 'addExpense', {
      tripId: TRIP, date: '2027-03-01', expenseId: id, currency: 'JPY', amount: '1000', payerId: ownerMid, splitMethod: 'percent',
      splits: [{ memberId: ownerMid, value: '50' }, { memberId: memberMid, value: '50.0' }],
    });
    expect(body.splits).toEqual([{ memberId: ownerMid, value: '50' }, { memberId: memberMid, value: '50' }]);
  });

  const bad: Array<[string, Record<string, unknown>, string]> = [
    ['金額超過幣別小數位', { currency: 'JPY', amount: '100.5', splitMethod: 'equal', splits: [{ memberId: 'A' }] }, 'DATA_VALIDATION（HTTP 400） 資料格式不正確：amount'],
    ['金額是負數', { currency: 'HKD', amount: '-1', splitMethod: 'equal', splits: [{ memberId: 'A' }] }, 'DATA_VALIDATION（HTTP 400） 資料格式不正確：amount'],
    ['金額有千分位', { currency: 'HKD', amount: '1,000', splitMethod: 'equal', splits: [{ memberId: 'A' }] }, 'DATA_VALIDATION（HTTP 400） 資料格式不正確：amount'],
    ['指定金額超過小數位', { currency: 'HKD', amount: '1', splitMethod: 'exact', splits: [{ memberId: 'A', value: '0.555' }, { memberId: 'B', value: '0.445' }] }, '資料格式不正確：splits[0].value'],
    ['百分比三位小數', { currency: 'JPY', amount: '100', splitMethod: 'percent', splits: [{ memberId: 'A', value: '33.333' }] }, '資料格式不正確：splits[0].value'],
    ['百分比超過 999', { currency: 'JPY', amount: '100', splitMethod: 'percent', splits: [{ memberId: 'A', value: '1000' }] }, '資料格式不正確：splits[0].value'],
    ['份數帶小數', { currency: 'JPY', amount: '100', splitMethod: 'shares', splits: [{ memberId: 'A', value: '1.5' }] }, '資料格式不正確：splits[0].value'],
    ['份數是 0', { currency: 'JPY', amount: '100', splitMethod: 'shares', splits: [{ memberId: 'A', value: '0' }] }, '資料格式不正確：splits[0].value'],
    ['份數是數字不是字串', { currency: 'JPY', amount: '100', splitMethod: 'shares', splits: [{ memberId: 'A', value: 2 }] }, 'splits.0.value: Invalid input: expected string'],
    ['均分帶 value', { currency: 'JPY', amount: '100', splitMethod: 'equal', splits: [{ memberId: 'A', value: '1' }] }, '資料格式不正確：均分（equal）不帶 splits[0].value'],
    ['沒給日期', { currency: 'JPY', amount: '100', splitMethod: 'equal', splits: [{ memberId: 'A' }], date: undefined }, 'date'],
    ['日期是 null', { currency: 'JPY', amount: '100', splitMethod: 'equal', splits: [{ memberId: 'A' }], date: null }, 'date'],
    ['金額是數字不是字串', { currency: 'JPY', amount: 100, splitMethod: 'equal', splits: [{ memberId: 'A' }] }, 'amount: Invalid input: expected string'],
  ];
  for (const [label, args, expected] of bad) {
    it(`不合法的值被擋：${label}`, async () => {
      const id = uuid();
      const splits = (args.splits as Array<{ memberId: string; value?: unknown }>).map((s) => ({ ...s, memberId: s.memberId === 'A' ? ownerMid : memberMid }));
      const r = await call(OWNER, WRITE, 'addExpense', { tripId: TRIP, expenseId: id, payerId: ownerMid, date: '2027-03-01', ...args, splits });
      expect(r.isError, text(r)).toBe(true);
      expect(text(r)).toContain(expected);
      expect((await restLedger()).expenses.some((e: any) => e.id === id)).toBe(false);
    });
  }
});

describe('id 與重送', () => {
  it('不給 id 時由伺服器產生；重送同一個 id 不會重複新增', async () => {
    const generated = await ok(OWNER, WRITE, 'addExpense', {
      tripId: TRIP, date: '2027-03-01', currency: 'TWD', amount: '300', payerId: ownerMid, splitMethod: 'equal', splits: [{ memberId: ownerMid }],
    });
    expect(generated.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/);

    const id = uuid();
    const args = { tripId: TRIP, expenseId: id, date: '2027-03-01', currency: 'TWD', amount: '120', payerId: ownerMid, splitMethod: 'equal', splits: [{ memberId: ownerMid }] };
    await ok(OWNER, WRITE, 'addExpense', args);
    const again = await ok(OWNER, WRITE, 'addExpense', args);
    expect(again).toMatchObject({ id, amount: '120', version: 1 });
    expect((await restLedger()).expenses.filter((e: any) => e.id === id)).toHaveLength(1);
  });
});

describe('updateExpense', () => {
  it('只給金額時依原幣別換算；只給分攤時依原分攤方式解析；修改者記成 Bot', async () => {
    const id = uuid();
    await api.request('PUT', `/api/trips/${TRIP}/expenses/${id}`, {
      as: OWNER, json: { currency: 'HKD', amount: 1000, payerId: ownerMid, splitMethod: 'exact', splits: [{ memberId: ownerMid, value: 500 }, { memberId: memberMid, value: 500 }], date: '2027-03-01' },
    });
    const body = await ok(MEMBER, ['trips:write'], 'updateExpense', {
      tripId: TRIP, expenseId: id, expectedVersion: 1, amount: '20.4', splits: [{ memberId: ownerMid, value: '10.2' }, { memberId: memberMid, value: '10.20' }],
    });
    expect(body).toMatchObject({ amount: '20.40', version: 2, splits: [{ memberId: ownerMid, value: '10.20' }, { memberId: memberMid, value: '10.20' }] });
    expect(body.createdByBot).toBeNull();
    expect(body.updatedByBot).toMatchObject({ name: 'expense-bot' });
    expect((await restLedger()).expenses.find((e: any) => e.id === id).amount).toBe(2040);
  });

  it('改幣別時沒給金額會被擋', async () => {
    const id = uuid();
    await ok(OWNER, WRITE, 'addExpense', { tripId: TRIP, date: '2027-03-01', expenseId: id, currency: 'TWD', amount: '100', payerId: ownerMid, splitMethod: 'equal', splits: [{ memberId: ownerMid }] });
    const r = await call(OWNER, WRITE, 'updateExpense', { tripId: TRIP, expenseId: id, expectedVersion: 1, currency: 'JPY' });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('DATA_VALIDATION');
  });

  it('不存在的支出回 DATA_NOT_FOUND', async () => {
    const r = await call(OWNER, WRITE, 'updateExpense', { tripId: TRIP, expenseId: uuid(), expectedVersion: 1, amount: '1' });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('DATA_NOT_FOUND');
  });
});

describe('還款', () => {
  it('新增、只改金額、刪除', async () => {
    const id = uuid();
    const added = await ok(OWNER, WRITE, 'addRepayment', { tripId: TRIP, repaymentId: id, currency: 'HKD', amount: '12.3', fromId: memberMid, toId: ownerMid, date: '2026-04-05' });
    expect(added).toMatchObject({ id, amount: '12.30', createdByBot: { name: 'expense-bot' } });
    const updated = await ok(OWNER, ['trips:write'], 'updateRepayment', { tripId: TRIP, repaymentId: id, expectedVersion: 1, amount: '15' });
    expect(updated).toMatchObject({ amount: '15.00', version: 2 });
    expect((await restLedger()).repayments.find((r: any) => r.id === id).amount).toBe(1500);
    await ok(OWNER, ['trips:delete'], 'deleteRepayment', { tripId: TRIP, repaymentId: id, expectedVersion: 2 });
    expect((await restLedger()).repayments.some((r: any) => r.id === id)).toBe(false);
  });

  it('還款金額不合法被擋', async () => {
    const r = await call(OWNER, WRITE, 'addRepayment', { tripId: TRIP, repaymentId: uuid(), currency: 'JPY', amount: '1.5', fromId: memberMid, toId: ownerMid, date: '2026-04-05' });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('DATA_VALIDATION');
  });
});

describe('分帳成員', () => {
  it('新增、修改、刪除沒有帳號的成員', async () => {
    const id = uuid();
    const added = await ok(OWNER, WRITE, 'addExpenseMember', { tripId: TRIP, memberId: id, name: '阿姨', defaultShares: 2 });
    expect(added).toMatchObject({ id, name: '阿姨', userId: null, defaultShares: 2, version: 1 });
    const updated = await ok(OWNER, WRITE, 'updateExpenseMember', { tripId: TRIP, memberId: id, expectedVersion: 1, name: '大阿姨' });
    expect(updated).toMatchObject({ name: '大阿姨', version: 2 });
    await ok(OWNER, ['trips:delete'], 'deleteExpenseMember', { tripId: TRIP, memberId: id, expectedVersion: 2 });
    expect((await restLedger()).members.some((m: any) => m.id === id)).toBe(false);
  });

  it('Bot 不能幫分帳成員對應帳號：新增與修改都不接受 userId', async () => {
    const id = uuid();
    const add = await call(OWNER, WRITE, 'addExpenseMember', { tripId: TRIP, memberId: id, name: '想對應的人', userId: userIdFor(VIEWER) });
    expect(add.isError, text(add)).toBe(true);
    expect((await restLedger()).members.some((m: any) => m.id === id)).toBe(false);

    await ok(OWNER, WRITE, 'addExpenseMember', { tripId: TRIP, memberId: id, name: '想對應的人' });
    const patch = await call(OWNER, WRITE, 'updateExpenseMember', { tripId: TRIP, memberId: id, expectedVersion: 1, userId: userIdFor(VIEWER) });
    expect(patch.isError, text(patch)).toBe(true);
    expect((await restLedger()).members.find((m: any) => m.id === id)).toMatchObject({ userId: null, version: 1 });

    const ownerMember = (await restLedger()).members.find((m: any) => m.id === ownerMid);
    const unlink = await call(OWNER, WRITE, 'updateExpenseMember', { tripId: TRIP, memberId: ownerMid, expectedVersion: ownerMember.version, userId: null });
    expect(unlink.isError, text(unlink)).toBe(true);
    expect((await restLedger()).members.find((m: any) => m.id === ownerMid).userId).toBe(userIdFor(OWNER));
  });
});

describe('updateExpenseSettings', () => {
  it('修改結算幣別與匯率', async () => {
    const before = await ok(OWNER, ['trips:read'], 'getExpenseLedger', { tripId: TRIP });
    const body = await ok(OWNER, WRITE, 'updateExpenseSettings', { tripId: TRIP, expectedVersion: before.settings.version, settlementCurrency: 'TWD', rates: { JPY: '0.21' } });
    expect(body).toMatchObject({ settlementCurrency: 'TWD', rates: { JPY: '0.21' }, version: before.settings.version + 1 });
  });

  it('版本不符回 STALE_ENTRY', async () => {
    const r = await call(OWNER, WRITE, 'updateExpenseSettings', { tripId: TRIP, expectedVersion: 0, homeCurrency: 'TWD' });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('STALE_ENTRY');
  });
});

describe('權限：存取範圍與成員角色的交集', () => {
  const writes = (): Array<[string, Record<string, unknown>]> => [
    ['addExpense', { tripId: TRIP, date: '2027-03-01', expenseId: uuid(), currency: 'TWD', amount: '1', payerId: ownerMid, splitMethod: 'equal', splits: [{ memberId: ownerMid }] }],
    ['addRepayment', { tripId: TRIP, repaymentId: uuid(), currency: 'TWD', amount: '1', fromId: ownerMid, toId: memberMid, date: '2026-04-05' }],
    ['addExpenseMember', { tripId: TRIP, memberId: uuid(), name: '路人' }],
    ['updateExpenseSettings', { tripId: TRIP, expectedVersion: 99, homeCurrency: 'TWD' }],
  ];

  it('viewer 的 Bot 即使有 trips:write 也寫不了', async () => {
    const before = JSON.stringify(await restLedger());
    for (const [name, args] of writes()) {
      const r = await call(VIEWER, WRITE, name, args);
      expect(r.isError, name).toBe(true);
      expect(text(r), name).toContain('PERM_DENIED');
    }
    expect(JSON.stringify(await restLedger())).toBe(before);
  });

  it('沒有 trips:write 寫不了', async () => {
    for (const [name, args] of writes()) {
      const r = await call(OWNER, ['trips:read', 'trips:delete'], name, args);
      expect(r.isError, name).toBe(true);
      expect(text(r), name).toContain('trips:write');
    }
  });

  it('刪除需要 trips:delete；viewer 的 Bot 有 trips:delete 也刪不了', async () => {
    const id = uuid();
    await ok(OWNER, WRITE, 'addExpense', { tripId: TRIP, date: '2027-03-01', expenseId: id, currency: 'TWD', amount: '1', payerId: ownerMid, splitMethod: 'equal', splits: [{ memberId: ownerMid }] });
    const noScope = await call(OWNER, WRITE, 'deleteExpense', { tripId: TRIP, expenseId: id, expectedVersion: 1 });
    expect(noScope.isError).toBe(true);
    expect(text(noScope)).toContain('trips:delete');
    const viewer = await call(VIEWER, ['trips:delete'], 'deleteExpense', { tripId: TRIP, expenseId: id, expectedVersion: 1 });
    expect(viewer.isError).toBe(true);
    expect(text(viewer)).toContain('PERM_DENIED');
    expect((await restLedger()).expenses.some((e: any) => e.id === id)).toBe(true);
    await ok(MEMBER, ['trips:delete'], 'deleteExpense', { tripId: TRIP, expenseId: id, expectedVersion: 1 });
    expect((await restLedger()).expenses.some((e: any) => e.id === id)).toBe(false);
  });

  it('viewer 的 Bot 改支出時，先讀原幣別也不會繞過寫入權限', async () => {
    const id = uuid();
    await ok(OWNER, WRITE, 'addExpense', { tripId: TRIP, date: '2027-03-01', expenseId: id, currency: 'TWD', amount: '1', payerId: ownerMid, splitMethod: 'equal', splits: [{ memberId: ownerMid }] });
    const r = await call(VIEWER, WRITE, 'updateExpense', { tripId: TRIP, expenseId: id, expectedVersion: 1, amount: '5' });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('PERM_DENIED');
    expect((await restLedger()).expenses.find((e: any) => e.id === id).amount).toBe(1);
  });
});
