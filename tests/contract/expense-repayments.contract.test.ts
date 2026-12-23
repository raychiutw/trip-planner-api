import { describe, it, expect, beforeAll } from 'vitest';
import type { z } from '@hono/zod-openapi';
import { createTestDb } from '../baseline/setup';
import { mockEnv, seedTrip, userIdFor } from '../baseline/helpers';
import { createApi, type Api } from '../baseline/http';
import { ApiError } from '../../src/schemas/common';
import { contractIssues, expectContract } from './support';
import * as S from '../../src/schemas/expense-ledger';
import { ExpenseCurrencyInUseError } from '../../src/schemas/expense-settings';

const OWNER = 'rep-owner@test.com';
const MEMBER = 'rep-member@test.com';
const VIEWER = 'rep-viewer@test.com';
const STRANGER = 'rep-stranger@test.com';

let db: D1Database;
let api: Api;

const hits = new Map<string, Set<number>>();

async function call(method: string, tmpl: string, url: string, opts: { as?: string | null; json?: unknown; scopes?: string[]; headers?: Record<string, string> } = {}): Promise<Response> {
  const res = await api.request(method, url, {
    ...(opts.as ? { as: opts.as } : {}), ...(opts.scopes ? { scopes: opts.scopes } : {}), ...(opts.headers ? { headers: opts.headers } : {}), json: opts.json,
  });
  const key = `${method.toLowerCase()} ${tmpl}`;
  if (!hits.has(key)) hits.set(key, new Set());
  hits.get(key)!.add(res.status);
  return res;
}

async function addUser(email: string, displayName: string | null): Promise<void> {
  await db.prepare('INSERT OR IGNORE INTO users (id, email, display_name) VALUES (?, ?, ?)').bind(userIdFor(email), email, displayName).run();
}

async function setRole(tripId: string, email: string, role: string | null): Promise<void> {
  await db.prepare('DELETE FROM trip_permissions WHERE trip_id = ? AND user_id = ?').bind(tripId, userIdFor(email)).run();
  if (role) await db.prepare('INSERT INTO trip_permissions (user_id, trip_id, role) VALUES (?, ?, ?)').bind(userIdFor(email), tripId, role).run();
}

const LT = '/api/trips/{id}/ledger';
const RT = '/api/trips/{id}/repayments/{repaymentId}';
const ET = '/api/trips/{id}/expenses/{expenseId}';
const MT = '/api/trips/{id}/expense-members/{memberId}';
const ST = '/api/trips/{id}/expense-settings';
const ledgerUrl = (t: string) => `/api/trips/${t}/ledger`;
const repaymentUrl = (t: string, r: string) => `/api/trips/${t}/repayments/${r}`;
const expenseUrl = (t: string, e: string) => `/api/trips/${t}/expenses/${e}`;
const memberUrl = (t: string, m: string) => `/api/trips/${t}/expense-members/${m}`;
const settingsUrl = (t: string) => `/api/trips/${t}/expense-settings`;
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

type Ledger = z.infer<typeof S.ExpenseLedger>;
type RepaymentBody = z.infer<typeof S.Repayment>;

const good = <T>(schema: z.ZodTypeAny, body: T): T => { expectContract(schema, body); return body; };
const bad = <T>(schema: z.ZodTypeAny, body: T): T => { expect(contractIssues(schema, body), `文件 schema 應判定不合法：${JSON.stringify(body)}`).not.toEqual([]); return body; };

async function ledger(t: string, as = OWNER): Promise<Ledger> {
  const res = await call('GET', LT, ledgerUrl(t), { as });
  expect(res.status).toBe(200);
  const body = await res.json() as Ledger;
  expectContract(S.ExpenseLedger, body);
  return body;
}

async function newTrip(id: string, opts: { travel?: string[] } = {}): Promise<{ owner: string; member: string; viewer: string }> {
  await seedTrip(db, { id, owner: OWNER, published: 1 });
  await setRole(id, MEMBER, 'member');
  await setRole(id, VIEWER, 'viewer');
  if (opts.travel) {
    const r = await api.request('PATCH', settingsUrl(id), { as: OWNER, json: { expectedVersion: 0, travelCurrencies: opts.travel } });
    expect(r.status).toBe(200);
  }
  const l = await ledger(id);
  return { owner: l.members[0]!.id, member: l.members[1]!.id, viewer: l.members[2]!.id };
}

async function putRepayment(t: string, id: string, json: unknown, as = OWNER, scopes?: string[]): Promise<Response> {
  return call('PUT', RT, repaymentUrl(t, id), { as, json, scopes });
}
async function patchRepayment(t: string, id: string, json: unknown, as = OWNER): Promise<Response> {
  return call('PATCH', RT, repaymentUrl(t, id), { as, json });
}
async function deleteRepayment(t: string, id: string, expectedVersion: number | null, as = OWNER, scopes?: string[]): Promise<Response> {
  const q = expectedVersion === null ? '' : `?expectedVersion=${expectedVersion}`;
  return call('DELETE', RT, repaymentUrl(t, id) + q, { as, scopes });
}

beforeAll(async () => {
  db = await createTestDb();
  api = createApi({ env: mockEnv(db) });
  await addUser(OWNER, '阿東');
  await addUser(MEMBER, '小美');
  await addUser(VIEWER, '老王');
  await addUser(STRANGER, '路人');
});

describe('還款：新增', () => {
  const T = 'rep-create';
  let ids: { owner: string; member: string; viewer: string };
  beforeAll(async () => { ids = await newTrip(T, { travel: ['JPY'] }); });

  it('PUT 用戶端 UUID 新增：201、version 1、記下建立者；被引用的自動帶入成員這時才存起來；整本讀取看得到', async () => {
    const body = good(S.RepaymentCreate, { currency: 'TWD', amount: 1500, fromId: ids.member, toId: ids.owner, date: '2027-03-05', note: '晚餐錢' });
    const res = await putRepayment(T, uuid(1), body, MEMBER);
    expect(res.status).toBe(201);
    const r = await res.json() as RepaymentBody;
    expectContract(S.Repayment, r);
    expect(r).toMatchObject({
      id: uuid(1), currency: 'TWD', amount: 1500, fromId: ids.member, toId: ids.owner, date: '2027-03-05', note: '晚餐錢',
      createdBy: userIdFor(MEMBER), updatedBy: userIdFor(MEMBER), createdByBot: null, updatedByBot: null, version: 1,
    });
    const l = await ledger(T);
    expect(l.repayments.map((x) => x.id)).toEqual([uuid(1)]);
    expect(l.members.map((m) => [m.name, m.version])).toEqual([['阿東', 1], ['小美', 1], ['老王', 0]]);
  });

  it('同 id 重送回 200 與目前那筆，不比對內容；id 已存在於其他行程回 404', async () => {
    const res = await putRepayment(T, uuid(1), { currency: 'JPY', amount: 1, fromId: ids.owner, toId: ids.viewer, date: '2027-03-06' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ currency: 'TWD', amount: 1500, version: 1 });
    const other = await newTrip('rep-create-other');
    expect((await putRepayment('rep-create-other', uuid(1), { currency: 'TWD', amount: 1, fromId: other.owner, toId: other.member, date: '2027-03-06' })).status).toBe(404);
  });

  it('付款與收款是同一位、幣別不在本國或旅行幣別、成員不存在、金額不是正整數 → 400 DATA_VALIDATION 並帶 reason', async () => {
    const base = { currency: 'JPY', amount: 1000, fromId: ids.owner, toId: ids.member, date: '2027-03-06' };
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ toId: ids.owner }, 'SAME_MEMBER'],
      [{ currency: 'EUR' }, 'CURRENCY_NOT_ALLOWED'],
      [{ amount: 0 }, 'AMOUNT_INVALID'],
      [{ amount: 12.5 }, 'AMOUNT_INVALID'],
      [{ fromId: uuid(999) }, 'MEMBER_UNKNOWN'],
      [{ toId: uuid(999) }, 'MEMBER_UNKNOWN'],
    ];
    for (const [i, [patch, reason]] of cases.entries()) {
      const res = await putRepayment(T, uuid(10 + i), { ...base, ...patch });
      expect(res.status, reason).toBe(400);
      const body = await res.json() as { error: { code: string; reason: string } };
      expectContract(S.ExpenseInvalidError, body);
      expect(body.error).toMatchObject({ code: 'DATA_VALIDATION', reason });
    }
    expect((await ledger(T)).repayments.map((r) => r.id)).toEqual([uuid(1)]);
  });

  it('欄位格式不符 → 400 DATA_VALIDATION：缺必填欄位、日期不對、幣別不在清單、備註太長、id 不是 UUID', async () => {
    const base = { currency: 'JPY', amount: 1000, fromId: ids.owner, toId: ids.member, date: '2027-03-06' };
    const cases: Array<[string, unknown]> = [
      [uuid(20), bad(S.RepaymentCreate, { ...base, date: undefined })],
      [uuid(21), bad(S.RepaymentCreate, { ...base, date: null })],
      [uuid(22), { ...base, date: '2027-02-30' }],
      [uuid(23), bad(S.RepaymentCreate, { ...base, currency: 'XXX' })],
      [uuid(24), bad(S.RepaymentCreate, { ...base, note: 'x'.repeat(2001) })],
      [uuid(25), bad(S.RepaymentCreate, { ...base, fromId: 5 })],
      ['NOT-A-UUID', base],
    ];
    for (const [id, body] of cases) {
      const res = await putRepayment(T, id, body);
      expect(res.status, JSON.stringify(body).slice(0, 80)).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('DATA_VALIDATION');
    }
  });

  it('viewer、非成員、只有 trips:read 的憑證不能新增（403）；匿名 401', async () => {
    const body = { currency: 'JPY', amount: 1000, fromId: ids.owner, toId: ids.member, date: '2027-03-06' };
    expect((await putRepayment(T, uuid(30), body, VIEWER)).status).toBe(403);
    expect((await putRepayment(T, uuid(30), body, STRANGER)).status).toBe(403);
    expect((await putRepayment(T, uuid(30), body, OWNER, ['trips:read'])).status).toBe(403);
    expect((await call('PUT', RT, repaymentUrl(T, uuid(30)), { json: body })).status).toBe(401);
  });

  it('整本讀取依日期、建立時間排序', async () => {
    expect((await putRepayment(T, uuid(32), { currency: 'JPY', amount: 2000, fromId: ids.viewer, toId: ids.owner, date: '2027-03-07' })).status).toBe(201);
    expect((await putRepayment(T, uuid(31), { currency: 'JPY', amount: 2000, fromId: ids.viewer, toId: ids.owner, date: '2027-03-01' })).status).toBe(201);
    expect((await ledger(T)).repayments.map((r) => r.id)).toEqual([uuid(31), uuid(1), uuid(32)]);
  });
});

describe('還款：修改與刪除', () => {
  const T = 'rep-update';
  let ids: { owner: string; member: string; viewer: string };
  beforeAll(async () => {
    ids = await newTrip(T, { travel: ['JPY'] });
    expect((await putRepayment(T, uuid(100), { currency: 'JPY', amount: 3000, fromId: ids.member, toId: ids.owner, date: '2027-03-01' }, MEMBER)).status).toBe(201);
  });

  it('PATCH 只改送出的欄位，記下最後修改者，version 加 1；空字串的備註存成 null', async () => {
    const res = await patchRepayment(T, uuid(100), good(S.RepaymentPatch, { expectedVersion: 1, amount: 2500, note: '  ' }));
    expect(res.status).toBe(200);
    const r = await res.json() as RepaymentBody;
    expectContract(S.Repayment, r);
    expect(r).toMatchObject({ amount: 2500, currency: 'JPY', fromId: ids.member, toId: ids.owner, date: '2027-03-01', note: null, createdBy: userIdFor(MEMBER), updatedBy: userIdFor(OWNER), version: 2 });
  });

  it('驗證以修改後的整筆為準：把收款改成付款的人 → 400 SAME_MEMBER；改成沒在設定裡的幣別 → CURRENCY_NOT_ALLOWED', async () => {
    const same = await patchRepayment(T, uuid(100), { expectedVersion: 2, toId: ids.member });
    expect(same.status).toBe(400);
    expect(((await same.json()) as { error: { reason: string } }).error.reason).toBe('SAME_MEMBER');
    const cur = await patchRepayment(T, uuid(100), { expectedVersion: 2, currency: 'USD' });
    expect(((await cur.json()) as { error: { reason: string } }).error.reason).toBe('CURRENCY_NOT_ALLOWED');
  });

  it('expectedVersion 不符 → 409 STALE_ENTRY 並帶目前那筆；缺 expectedVersion 或沒有可改的欄位 → 400；不存在 → 404；viewer 403', async () => {
    const stale = await patchRepayment(T, uuid(100), { expectedVersion: 1, amount: 1 });
    expect(stale.status).toBe(409);
    const body = await stale.json() as { error: { code: string; current: RepaymentBody } };
    expectContract(S.RepaymentStaleError, body);
    expect(body.error.current).toMatchObject({ id: uuid(100), version: 2, amount: 2500 });
    expect((await patchRepayment(T, uuid(100), { amount: 1 })).status).toBe(400);
    expect((await patchRepayment(T, uuid(100), { expectedVersion: 2 })).status).toBe(400);
    expect((await patchRepayment(T, uuid(199), { expectedVersion: 1, amount: 1 })).status).toBe(404);
    expect((await patchRepayment(T, uuid(100), { expectedVersion: 2, amount: 1 }, VIEWER)).status).toBe(403);
  });

  it('DELETE 帶 expectedVersion（query）；不符 409 帶目前那筆；缺 → 400；viewer 403；匿名 401；刪除後 404', async () => {
    const stale = await deleteRepayment(T, uuid(100), 1);
    expect(stale.status).toBe(409);
    expectContract(S.RepaymentStaleError, await stale.json());
    expect((await deleteRepayment(T, uuid(100), null)).status).toBe(400);
    expect((await deleteRepayment(T, uuid(100), 2, VIEWER)).status).toBe(403);
    expect((await call('DELETE', RT, repaymentUrl(T, uuid(100)) + '?expectedVersion=2')).status).toBe(401);
    const res = await deleteRepayment(T, uuid(100), 2, MEMBER);
    expect(res.status).toBe(200);
    const body = await res.json();
    expectContract(S.ExpenseDeleted, body);
    expect(body).toEqual({ id: uuid(100), deleted: true });
    expect((await deleteRepayment(T, uuid(100), 2)).status).toBe(404);
    expect((await ledger(T)).repayments).toEqual([]);
  });
});

describe('使用中不能移除：分帳成員', () => {
  const T = 'rep-member-in-use';
  let ids: { owner: string; member: string; viewer: string };
  beforeAll(async () => {
    ids = await newTrip(T);
    expect((await putRepayment(T, uuid(200), { currency: 'TWD', amount: 100, fromId: ids.viewer, toId: ids.member, date: '2027-03-01' })).status).toBe(201);
  });

  it('被還款引用的成員（付款或收款）不能刪除：409 EXPENSE_MEMBER_IN_USE；還款刪掉後就能刪', async () => {
    for (const id of [ids.viewer, ids.member]) {
      const res = await call('DELETE', MT, memberUrl(T, id) + '?expectedVersion=1', { as: OWNER });
      expect(res.status, id).toBe(409);
      const body = await res.json() as { error: { code: string } };
      expectContract(ApiError, body);
      expect(body.error.code).toBe('EXPENSE_MEMBER_IN_USE');
    }
    expect((await deleteRepayment(T, uuid(200), 1)).status).toBe(200);
    expect((await call('DELETE', MT, memberUrl(T, ids.viewer) + '?expectedVersion=1', { as: OWNER })).status).toBe(200);
    expect((await call('DELETE', MT, memberUrl(T, ids.member) + '?expectedVersion=1', { as: OWNER })).status).toBe(200);
  });
});

describe('使用中不能移除：幣別', () => {
  const T = 'rep-currency-in-use';
  let ids: { owner: string; member: string; viewer: string };
  let version = 1;
  async function patchSettings(json: Record<string, unknown>): Promise<Response> {
    const res = await call('PATCH', ST, settingsUrl(T), { as: OWNER, json: { expectedVersion: version, ...json } });
    if (res.status === 200) version += 1;
    return res;
  }
  async function expectInUse(res: Response, currencies: string[]): Promise<void> {
    expect(res.status).toBe(409);
    const body = await res.json() as { error: { code: string; currencies: string[] } };
    expectContract(ExpenseCurrencyInUseError, body);
    expect(body.error).toMatchObject({ code: 'EXPENSE_CURRENCY_IN_USE', currencies });
  }
  beforeAll(async () => {
    ids = await newTrip(T, { travel: ['JPY', 'USD', 'KRW'] });
    expect((await call('PUT', ET, expenseUrl(T, uuid(300)), { as: OWNER, json: { currency: 'JPY', amount: 1000, payerId: ids.owner, splitMethod: 'equal', splits: [{ memberId: ids.owner }], date: '2027-03-01' } })).status).toBe(201);
    expect((await putRepayment(T, uuid(301), { currency: 'USD', amount: 500, fromId: ids.member, toId: ids.owner, date: '2027-03-01' })).status).toBe(201);
  });

  it('被支出或還款用到的旅行幣別不能移除：409 EXPENSE_CURRENCY_IN_USE 並列出幣別；設定不變', async () => {
    await expectInUse(await patchSettings({ travelCurrencies: ['USD', 'KRW'] }), ['JPY']);
    await expectInUse(await patchSettings({ travelCurrencies: ['JPY'] }), ['USD']);
    await expectInUse(await patchSettings({ travelCurrencies: [] }), ['JPY', 'USD']);
    expect((await ledger(T)).settings).toMatchObject({ travelCurrencies: ['JPY', 'USD', 'KRW'], version: 1 });
  });

  it('沒被用到的可以移除；調整順序、在本國與旅行幣別之間搬動都可以', async () => {
    expect((await patchSettings({ travelCurrencies: ['USD', 'JPY'] })).status).toBe(200);
    expect((await patchSettings({ homeCurrency: 'JPY', travelCurrencies: ['USD', 'TWD'] })).status).toBe(200);
    expect((await ledger(T)).settings).toMatchObject({ homeCurrency: 'JPY', travelCurrencies: ['USD', 'TWD'] });
  });

  it('本國幣別被用到時也不能換掉', async () => {
    await expectInUse(await patchSettings({ homeCurrency: 'EUR' }), ['JPY']);
  });

  it('支出、還款刪掉後，那個幣別就能移除', async () => {
    expect((await call('DELETE', ET, expenseUrl(T, uuid(300)) + '?expectedVersion=1', { as: OWNER })).status).toBe(200);
    expect((await deleteRepayment(T, uuid(301), 1)).status).toBe(200);
    expect((await patchSettings({ homeCurrency: 'TWD', travelCurrencies: [] })).status).toBe(200);
  });
});

describe('行程連動', () => {
  async function fillLedger(t: string, base: number): Promise<{ owner: string; member: string; viewer: string }> {
    const ids = await newTrip(t, { travel: ['JPY'] });
    expect((await call('PUT', MT, memberUrl(t, uuid(base)), { as: OWNER, json: { name: '名字型' } })).status).toBe(201);
    expect((await call('PUT', ET, expenseUrl(t, uuid(base + 1)), { as: OWNER, json: { currency: 'JPY', amount: 1000, payerId: ids.owner, splitMethod: 'equal', splits: [{ memberId: ids.owner }, { memberId: ids.member }], date: '2027-03-01' } })).status).toBe(201);
    expect((await putRepayment(t, uuid(base + 2), { currency: 'JPY', amount: 500, fromId: ids.member, toId: ids.owner, date: '2027-03-01' })).status).toBe(201);
    return ids;
  }
  const count = async (table: string, tripId: string) =>
    (await db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE trip_id = ?`).bind(tripId).first<{ n: number }>())!.n;
  const LEDGER_TABLES = ['trip_expense_settings', 'trip_expense_members', 'trip_expenses', 'trip_expense_repayments'];

  it('刪除行程會一併刪除分帳設定、分帳成員、支出、還款', async () => {
    const T = 'rep-link-delete';
    await fillLedger(T, 600);
    for (const table of LEDGER_TABLES) expect(await count(table, T), table).toBeGreaterThan(0);
    expect((await api.request('DELETE', `/api/trips/${T}`, { as: OWNER })).status).toBe(200);
    for (const table of LEDGER_TABLES) expect(await count(table, T), table).toBe(0);
  });

  it('從分享連結 clone 出來的行程沒有分帳資料（分帳設定回到預設、成員只有自動帶入的自己）', async () => {
    const T = 'rep-link-clone';
    await fillLedger(T, 610);
    const share = await api.request('POST', `/api/trips/${T}/shares`, { as: OWNER, json: {} });
    expect(share.status).toBe(200);
    const { token } = await share.json() as { token: string };
    const res = await api.request('POST', `/api/share/${token}/clone`, { as: STRANGER, headers: { 'CF-Connecting-IP': '198.51.100.41' } });
    expect(res.status).toBe(201);
    const { tripId } = await res.json() as { tripId: string };
    for (const table of LEDGER_TABLES) expect(await count(table, tripId), table).toBe(0);
    const l = await ledger(tripId, STRANGER);
    expect(l).toMatchObject({ expenses: [], repayments: [], settings: { homeCurrency: 'TWD', travelCurrencies: [], version: 0 } });
    expect(l.members.map((m) => [m.name, m.version])).toEqual([['路人', 0]]);
  });

  it('匯入檔即使夾帶分帳資料，匯入的行程也沒有分帳資料', async () => {
    const file = {
      schemaVersion: 1, meta: { name: '匯入行程', title: '匯入' }, days: [{ dayNum: 1, date: '2027-03-01', dayOfWeek: '一', label: 'D1', timeline: [] }],
      expenseSettings: { homeCurrency: 'JPY', travelCurrencies: ['USD'] },
      members: [{ id: uuid(620), name: '夾帶' }],
      expenses: [{ id: uuid(621), currency: 'JPY', amount: 1, payerId: uuid(620), splitMethod: 'equal', splits: [{ memberId: uuid(620) }] }],
      repayments: [{ id: uuid(622), currency: 'JPY', amount: 1, fromId: uuid(620), toId: uuid(620), date: '2027-03-01' }],
    };
    const res = await api.request('POST', '/api/trips/import', { as: STRANGER, json: file });
    expect(res.status).toBe(201);
    const { tripId } = await res.json() as { tripId: string };
    for (const table of LEDGER_TABLES) expect(await count(table, tripId), table).toBe(0);
    expect(await ledger(tripId, STRANGER)).toMatchObject({ expenses: [], repayments: [] });
  });

  it('歸檔的行程分帳照常可讀可寫', async () => {
    const T = 'rep-link-archived';
    const ids = await fillLedger(T, 630);
    expect((await api.request('PUT', `/api/trips/${T}/archive`, { as: OWNER })).status).toBe(200);
    const before = await ledger(T, MEMBER);
    expect(before.canWrite).toBe(true);
    expect(before.repayments.map((r) => r.id)).toEqual([uuid(632)]);
    expect((await putRepayment(T, uuid(633), { currency: 'TWD', amount: 100, fromId: ids.owner, toId: ids.member, date: '2027-04-01' }, MEMBER)).status).toBe(201);
    expect((await patchRepayment(T, uuid(632), { expectedVersion: 1, amount: 400 }, MEMBER)).status).toBe(200);
    expect((await call('PATCH', ET, expenseUrl(T, uuid(631)), { as: MEMBER, json: { expectedVersion: 1, title: '補記' } })).status).toBe(200);
    expect((await call('PATCH', ST, settingsUrl(T), { as: MEMBER, json: { expectedVersion: 1, travelCurrencies: ['JPY', 'USD'] } })).status).toBe(200);
    expect((await deleteRepayment(T, uuid(633), 1, MEMBER)).status).toBe(200);
    const after = await ledger(T, MEMBER);
    expect(after.repayments.map((r) => [r.id, r.amount])).toEqual([[uuid(632), 400]]);
  });
});

describe('未登入', () => {
  it('還款的寫入路由：匿名 401', async () => {
    for (const method of ['PUT', 'PATCH'] as const) {
      const res = await call(method, RT, repaymentUrl('rep-create', uuid(900)), { json: { expectedVersion: 1, amount: 1 } });
      expect(res.status, method).toBe(401);
      expectContract(ApiError, await res.json());
    }
  });
});

type Op = { requestBody?: unknown; security?: unknown[]; parameters?: Array<{ name: string; in: string }>; responses?: Record<string, { content?: unknown }> };
const EXPECTED = [
  { method: 'put', path: RT, body: true },
  { method: 'patch', path: RT, body: true },
  { method: 'delete', path: RT, body: false },
];

describe('/openapi.json 對還款有完整文件', () => {
  let paths: Record<string, Record<string, Op>>;
  beforeAll(async () => {
    const res = await api.request('GET', '/openapi.json', {});
    paths = ((await res.json()) as { paths: typeof paths }).paths;
  });

  it('路徑不含 /entries、/days、/notes、/segments 片段（App 的快取失效規則以這些片段判斷）', () => {
    for (const e of EXPECTED) expect(e.path).not.toMatch(/\/(entries|days|notes|segments)(\/|$)/);
  });

  it('路由存在、需要 bearer、寫入有 requestBody、DELETE 的 expectedVersion 在 query、成功回應有 schema', () => {
    for (const e of EXPECTED) {
      const op = paths[e.path]?.[e.method];
      expect(op, `${e.method} ${e.path} 缺文件`).toBeDefined();
      expect(op!.security).toEqual([{ bearerAuth: [] }]);
      if (e.body) expect(op!.requestBody, `${e.method} ${e.path}`).toBeDefined();
      else expect(op!.requestBody, `${e.method} ${e.path}`).toBeUndefined();
      if (e.method === 'delete') expect(op!.parameters?.some((p) => p.name === 'expectedVersion' && p.in === 'query')).toBe(true);
      const ok = Object.entries(op!.responses ?? {}).filter(([c, r]) => c.startsWith('2') && r.content);
      expect(ok.length).toBeGreaterThan(0);
    }
  });

  it('文件列出的每個狀態碼都被實際觸發過', () => {
    for (const e of EXPECTED) {
      const op = paths[e.path]?.[e.method];
      const got = hits.get(`${e.method} ${e.path}`) ?? new Set<number>();
      for (const code of Object.keys(op?.responses ?? {})) {
        expect(got.has(Number(code)), `${e.method} ${e.path} 文件列 ${code} 但測試沒觸發`).toBe(true);
      }
    }
  });
});
