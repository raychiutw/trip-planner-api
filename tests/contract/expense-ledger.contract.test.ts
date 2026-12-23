import { describe, it, expect, beforeAll } from 'vitest';
import type { z } from '@hono/zod-openapi';
import { createTestDb } from '../baseline/setup';
import { mockEnv, seedTrip, userIdFor } from '../baseline/helpers';
import { createApi, type Api } from '../baseline/http';
import { ApiError } from '../../src/schemas/common';
import { contractIssues, expectContract } from './support';
import * as S from '../../src/schemas/expense-ledger';

const OWNER = 'led-owner@test.com';
const MEMBER = 'led-member@test.com';
const VIEWER = 'led-viewer@test.com';
const NONAME = 'led-noname@test.com';
const STRANGER = 'led-stranger@test.com';
const TRIP = 'led-trip';

const OWNER_MID = '41eb154e-187a-5cb4-a1f3-155d6e71027f';
const MEMBER_MID = '70764e8b-0f5e-5ab4-9c0a-9406df481489';

let db: D1Database;
let api: Api;

const hits = new Map<string, Set<number>>();

async function call(method: string, tmpl: string, url: string, opts: { as?: string | null; json?: unknown; scopes?: string[] } = {}): Promise<Response> {
  const res = await api.request(method, url, { ...(opts.as ? { as: opts.as } : {}), ...(opts.scopes ? { scopes: opts.scopes } : {}), json: opts.json });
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

async function newTrip(id: string, opts: { published?: number; travel?: string[] } = {}): Promise<void> {
  await seedTrip(db, { id, owner: OWNER, published: opts.published ?? 0 });
  await setRole(id, MEMBER, 'member');
  await setRole(id, VIEWER, 'viewer');
  if (opts.travel) {
    const r = await api.request('PATCH', `/api/trips/${id}/expense-settings`, { as: OWNER, json: { expectedVersion: 0, travelCurrencies: opts.travel } });
    expect(r.status).toBe(200);
  }
}

beforeAll(async () => {
  db = await createTestDb();
  api = createApi({ env: mockEnv(db) });
  await addUser(OWNER, '阿東');
  await addUser(MEMBER, '小美');
  await addUser(VIEWER, '老王');
  await addUser(NONAME, null);
  await addUser(STRANGER, '路人');
  await newTrip(TRIP, { published: 1 });
});

const good = <T>(schema: z.ZodTypeAny, body: T): T => { expectContract(schema, body); return body; };
const bad = <T>(schema: z.ZodTypeAny, body: T): T => { expect(contractIssues(schema, body), `文件 schema 應判定不合法：${JSON.stringify(body)}`).not.toEqual([]); return body; };

const LT = '/api/trips/{id}/ledger';
const MT = '/api/trips/{id}/expense-members/{memberId}';
const ET = '/api/trips/{id}/expenses/{expenseId}';
const ledgerUrl = (t: string) => `/api/trips/${t}/ledger`;
const memberUrl = (t: string, m: string) => `/api/trips/${t}/expense-members/${m}`;
const expenseUrl = (t: string, e: string) => `/api/trips/${t}/expenses/${e}`;

type Member = z.infer<typeof S.ExpenseMember>;
type Ledger = z.infer<typeof S.ExpenseLedger>;

async function ledger(t: string, as = OWNER): Promise<Ledger> {
  const res = await call('GET', LT, ledgerUrl(t), { as });
  expect(res.status).toBe(200);
  const body = await res.json() as Ledger;
  expectContract(S.ExpenseLedger, body);
  return body;
}

describe('整本讀取', () => {
  it('還沒記過帳的行程：自動帶入 owner 與全部 companion（含 viewer），id 由行程＋帳號算出，名字用顯示名稱', async () => {
    const body = await ledger(TRIP);
    expect(body.tripId).toBe(TRIP);
    expect(body.settings).toMatchObject({ tripId: TRIP, homeCurrency: 'TWD', version: 0 });
    expect(body.expenses).toEqual([]);
    expect(body.members.map((m) => [m.name, m.version])).toEqual([['阿東', 0], ['小美', 0], ['老王', 0]]);
    expect(body.members[0]).toMatchObject({ id: OWNER_MID, userId: userIdFor(OWNER), defaultIncluded: true, defaultShares: 1 });
    expect(body.members[1]!.id).toBe(MEMBER_MID);
    expect(body).toMatchObject({ myMemberId: OWNER_MID, canWrite: true });
  });

  it('同一個人在不同裝置、不同時間讀到的 id 都一樣；讀取不會寫入資料庫', async () => {
    const a = await ledger(TRIP, MEMBER);
    const b = await ledger(TRIP, VIEWER);
    expect(a.members.map((m) => m.id)).toEqual(b.members.map((m) => m.id));
    expect(a).toMatchObject({ myMemberId: MEMBER_MID, canWrite: true });
    expect(b.canWrite).toBe(false);
    const n = await db.prepare('SELECT COUNT(*) AS n FROM trip_expense_members').first<{ n: number }>();
    expect(n!.n).toBe(0);
  });

  it('沒有顯示名稱的成員用 email @ 之前的部分；回應不含完整 email', async () => {
    const T = 'led-noname-trip';
    await newTrip(T);
    await setRole(T, NONAME, 'member');
    const res = await call('GET', LT, ledgerUrl(T), { as: OWNER });
    const text = await res.text();
    expect(text).not.toContain('@test.com');
    const body = JSON.parse(text) as Ledger;
    expect(body.members.find((m) => m.userId === userIdFor(NONAME))!.name).toBe('led-noname');
  });

  it('只放行成員：匿名 401；非成員 403（已發布的行程也一樣）；只有 favorites 範圍的第三方憑證 403；行程不存在 404', async () => {
    const anon = await call('GET', LT, ledgerUrl(TRIP));
    expect(anon.status).toBe(401);
    expectContract(ApiError, await anon.json());
    const denied = await call('GET', LT, ledgerUrl(TRIP), { as: STRANGER });
    expect(denied.status).toBe(403);
    expectContract(ApiError, await denied.json());
    expect((await call('GET', LT, ledgerUrl(TRIP), { as: OWNER, scopes: ['favorites:read'] })).status).toBe(403);
    const ro = await call('GET', LT, ledgerUrl(TRIP), { as: OWNER, scopes: ['trips:read'] });
    expect(ro.status).toBe(200);
    expect(((await ro.json()) as Ledger).canWrite).toBe(false);
    const missing = await call('GET', LT, ledgerUrl('led-missing'), { as: OWNER });
    expect(missing.status).toBe(404);
    expectContract(ApiError, await missing.json());
  });
});

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

async function putMember(t: string, id: string, json: unknown, as = OWNER): Promise<Response> {
  return call('PUT', MT, memberUrl(t, id), { as, json });
}
async function patchMember(t: string, id: string, json: unknown, as = OWNER): Promise<Response> {
  return call('PATCH', MT, memberUrl(t, id), { as, json });
}
async function deleteMember(t: string, id: string, expectedVersion: number | null, as = OWNER, scopes?: string[]): Promise<Response> {
  const q = expectedVersion === null ? '' : `?expectedVersion=${expectedVersion}`;
  return call('DELETE', MT, memberUrl(t, id) + q, { as, scopes });
}

describe('分帳成員：新增', () => {
  const T = 'led-members-create';
  beforeAll(async () => { await newTrip(T); });

  it('PUT 用戶端 UUID 新增只有名字的成員：201、version 1、預設包含、份數 1、排在現有成員之後；之後讀整本看得到', async () => {
    const body = good(S.ExpenseMemberCreate, { name: '  阿明的媽媽 ' });
    const res = await putMember(T, uuid(1), body, MEMBER);
    expect(res.status).toBe(201);
    const m = await res.json() as Member;
    expectContract(S.ExpenseMember, m);
    expect(m).toEqual({ id: uuid(1), name: '阿明的媽媽', userId: null, defaultIncluded: true, defaultShares: 1, sortOrder: 3, version: 1, createdByBot: null, updatedByBot: null });
    expect((await ledger(T)).members.map((x) => x.name)).toEqual(['阿東', '小美', '老王', '阿明的媽媽']);
  });

  it('同 id 重送回 200 與目前那筆，不比對內容、不重複建立', async () => {
    const res = await putMember(T, uuid(1), { name: '別的名字', defaultShares: 3 });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: uuid(1), name: '阿明的媽媽', defaultShares: 1, version: 1 });
    expect((await ledger(T)).members.filter((x) => x.id === uuid(1))).toHaveLength(1);
  });

  it('自動帶入、還沒存的成員 id 也視為已存在：回 200 與那筆（version 0）', async () => {
    const res = await putMember(T, OWNER_MID.replace(OWNER_MID, (await ledger(T)).members[0]!.id), { name: 'x' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ name: '阿東', version: 0 });
  });

  it('id 已存在於其他行程回 404', async () => {
    const O = 'led-members-other';
    await newTrip(O);
    expect((await putMember(O, uuid(1), { name: '搶 id' })).status).toBe(404);
  });

  it('可以在新增時就對應到行程成員；對應後那位成員不再自動帶入', async () => {
    const O = 'led-members-map';
    await newTrip(O);
    const res = await putMember(O, uuid(2), { name: '老王本人', userId: userIdFor(VIEWER), defaultIncluded: false, defaultShares: 2, sortOrder: 9 });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ userId: userIdFor(VIEWER), defaultIncluded: false, defaultShares: 2, sortOrder: 9 });
    const l = await ledger(O, VIEWER);
    expect(l.members.map((m) => m.name)).toEqual(['阿東', '小美', '老王本人']);
    expect(l.myMemberId).toBe(uuid(2));
  });

  it('驗證：名字空白、太長、份數不是正整數、id 不是 UUID → 400 DATA_VALIDATION；對應非成員 → 400 DATA_VALIDATION 並帶 reason；帳號已被對應 → 409', async () => {
    for (const body of [{}, { name: '   ' }, { name: 'x'.repeat(51) }, { name: 'a', defaultShares: 0 }, { name: 'a', defaultShares: 1.5 }, { name: 'a', defaultIncluded: 'yes' }, { name: 'a', sortOrder: 'x' }, { name: 1 }]) {
      const res = await putMember(T, uuid(10), body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      const b = await res.json() as { error: { code: string } };
      expectContract(ApiError, b);
      expect(b.error.code).toBe('DATA_VALIDATION');
    }
    bad(S.ExpenseMemberCreate, { name: 'a', defaultShares: 0 });
    for (const id of ['not-a-uuid', 'ABCDEF00-0000-4000-8000-000000000010', '{00000000-0000-4000-8000-000000000010}']) {
      expect((await putMember(T, id, { name: 'a' })).status, id).toBe(400);
    }
    const stranger = await putMember(T, uuid(10), { name: 'a', userId: userIdFor(STRANGER) });
    expect(stranger.status).toBe(400);
    const sb = await stranger.json();
    expectContract(S.ExpenseInvalidError, sb);
    expect(sb).toMatchObject({ error: { code: 'DATA_VALIDATION', reason: 'USER_NOT_TRIP_MEMBER' } });
    expect((await putMember(T, uuid(11), { name: 'b', userId: userIdFor(MEMBER) })).status).toBe(201);
    const taken = await putMember(T, uuid(12), { name: 'c', userId: userIdFor(MEMBER) });
    expect(taken.status).toBe(409);
    const tb = await taken.json() as { error: { code: string } };
    expectContract(ApiError, tb);
    expect(tb.error.code).toBe('EXPENSE_MEMBER_USER_TAKEN');
  });

  it('viewer、非成員、只有 trips:read 的憑證不能新增（403）；匿名 401', async () => {
    for (const who of [VIEWER, STRANGER]) {
      const res = await putMember(T, uuid(20), { name: 'x' }, who);
      expect(res.status, who).toBe(403);
      expectContract(ApiError, await res.json());
    }
    expect((await call('PUT', MT, memberUrl(T, uuid(20)), { as: OWNER, scopes: ['trips:read'], json: { name: 'x' } })).status).toBe(403);
    expect((await call('PUT', MT, memberUrl(T, uuid(20)), { json: { name: 'x' } })).status).toBe(401);
  });
});

describe('分帳成員：修改', () => {
  const T = 'led-members-patch';
  beforeAll(async () => { await newTrip(T); });

  it('修改自動帶入的成員帶 expectedVersion 0，這時才存進資料庫（version 1）；只改送出的欄位', async () => {
    const before = (await ledger(T)).members.find((m) => m.name === '小美')!;
    const res = await patchMember(T, before.id, good(S.ExpenseMemberPatch, { expectedVersion: 0, defaultShares: 3 }), MEMBER);
    expect(res.status).toBe(200);
    const m = await res.json() as Member;
    expectContract(S.ExpenseMember, m);
    expect(m).toEqual({ ...before, defaultShares: 3, version: 1 });
    const n = await db.prepare('SELECT COUNT(*) AS n FROM trip_expense_members WHERE trip_id = ?').bind(T).first<{ n: number }>();
    expect(n!.n).toBe(1);
  });

  it('expectedVersion 不符回 409 STALE_ENTRY 並帶目前那筆；缺 expectedVersion 或沒有可改的欄位 → 400', async () => {
    const id = (await ledger(T)).members.find((m) => m.name === '小美')!.id;
    const stale = await patchMember(T, id, { expectedVersion: 0, name: '舊版' });
    expect(stale.status).toBe(409);
    const sb = await stale.json();
    expectContract(S.ExpenseMemberStaleError, sb);
    expect(sb).toMatchObject({ error: { code: 'STALE_ENTRY', current: { id, name: '小美', defaultShares: 3, version: 1 } } });
    for (const body of [{ name: '沒版本' }, { expectedVersion: 1 }, { expectedVersion: -1, name: 'x' }]) {
      expect((await patchMember(T, id, body)).status, JSON.stringify(body)).toBe(400);
    }
  });

  it('改名、取消對應：取消對應後那個帳號不會被補回，也不再是「我」', async () => {
    const id = (await ledger(T)).members.find((m) => m.name === '小美')!.id;
    const res = await patchMember(T, id, { expectedVersion: 1, name: '美美', userId: null });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ name: '美美', userId: null, version: 2 });
    const l = await ledger(T, MEMBER);
    expect(l.members.map((m) => m.name)).toEqual(['阿東', '美美', '老王']);
    expect(l.myMemberId).toBeNull();
  });

  it('把名字型成員對應到帳號；帳號已被其他分帳成員對應 → 409 EXPENSE_MEMBER_USER_TAKEN', async () => {
    expect((await putMember(T, uuid(30), { name: '小美新身分' })).status).toBe(201);
    const res = await patchMember(T, uuid(30), { expectedVersion: 1, userId: userIdFor(MEMBER) });
    expect(res.status).toBe(200);
    expect((await ledger(T, MEMBER)).myMemberId).toBe(uuid(30));
    const ownerId = (await ledger(T)).members.find((m) => m.name === '阿東')!.id;
    expect((await patchMember(T, ownerId, { expectedVersion: 0, name: '阿東' })).status).toBe(200);
    const taken = await patchMember(T, uuid(30), { expectedVersion: 2, userId: userIdFor(OWNER) });
    expect(taken.status).toBe(409);
    const tb = await taken.json();
    expectContract(S.ExpenseMemberStaleError.or(ApiError), tb);
    expect(tb).toMatchObject({ error: { code: 'EXPENSE_MEMBER_USER_TAKEN' } });
  });

  it('不存在或屬於其他行程的成員 → 404；viewer 403', async () => {
    expect((await patchMember(T, uuid(99), { expectedVersion: 1, name: 'x' })).status).toBe(404);
    expect((await patchMember('led-members-create', uuid(30), { expectedVersion: 1, name: 'x' })).status).toBe(404);
    expect((await patchMember(T, uuid(30), { expectedVersion: 2, name: 'x' }, VIEWER)).status).toBe(403);
  });

  it('被移出行程時保留成員但取消對應；又被邀回會接回原成員', async () => {
    const R = 'led-members-rejoin';
    await newTrip(R);
    const id = (await ledger(R)).members.find((m) => m.name === '老王')!.id;
    expect((await patchMember(R, id, { expectedVersion: 0, defaultShares: 2 })).status).toBe(200);
    await setRole(R, VIEWER, null);
    const gone = (await ledger(R)).members.find((m) => m.id === id)!;
    expect(gone).toMatchObject({ name: '老王', userId: null, defaultShares: 2 });
    await setRole(R, VIEWER, 'viewer');
    const back = await ledger(R, VIEWER);
    expect(back.members.filter((m) => m.name === '老王')).toHaveLength(1);
    expect(back.myMemberId).toBe(id);
    expect(back.members.find((m) => m.id === id)).toMatchObject({ userId: userIdFor(VIEWER), defaultShares: 2 });
  });

  it('自動帶入但還沒存的成員被移出行程後就不再列出', async () => {
    const R = 'led-members-leave';
    await newTrip(R);
    await setRole(R, VIEWER, null);
    expect((await ledger(R)).members.map((m) => m.name)).toEqual(['阿東', '小美']);
  });
});

describe('分帳成員：刪除', () => {
  const T = 'led-members-delete';
  beforeAll(async () => { await newTrip(T); });

  it('刪除帶 expectedVersion（query）；刪掉的自動帶入成員不會被補回', async () => {
    const id = (await ledger(T)).members.find((m) => m.name === '老王')!.id;
    const res = await deleteMember(T, id, 0);
    expect(res.status).toBe(200);
    const b = await res.json();
    expectContract(S.ExpenseDeleted, b);
    expect(b).toEqual({ id, deleted: true });
    const l = await ledger(T, VIEWER);
    expect(l.members.map((m) => m.name)).toEqual(['阿東', '小美']);
    expect(l.myMemberId).toBeNull();
  });

  it('刪除已存的名字型成員；之後同 id 再 PUT、PATCH、DELETE 都是 404', async () => {
    expect((await putMember(T, uuid(40), { name: '暫時' })).status).toBe(201);
    expect((await deleteMember(T, uuid(40), 1, MEMBER)).status).toBe(200);
    expect((await putMember(T, uuid(40), { name: '暫時' })).status).toBe(404);
    expect((await patchMember(T, uuid(40), { expectedVersion: 2, name: 'x' })).status).toBe(404);
    expect((await deleteMember(T, uuid(40), 2)).status).toBe(404);
  });

  it('version 不符 → 409 並帶目前那筆；缺 expectedVersion → 400；viewer 403；匿名 401', async () => {
    expect((await putMember(T, uuid(41), { name: '留著' })).status).toBe(201);
    const stale = await deleteMember(T, uuid(41), 5);
    expect(stale.status).toBe(409);
    expectContract(S.ExpenseMemberStaleError, await stale.json());
    const missing = await deleteMember(T, uuid(41), null);
    expect(missing.status).toBe(400);
    expectContract(ApiError, await missing.json());
    const viewer = await deleteMember(T, uuid(41), 1, VIEWER);
    expect(viewer.status).toBe(403);
    expect((await call('DELETE', MT, memberUrl(T, uuid(41)) + '?expectedVersion=1')).status).toBe(401);
  });
});

type ExpenseBody = z.infer<typeof S.Expense>;

async function putExpense(t: string, id: string, json: unknown, as = OWNER): Promise<Response> {
  return call('PUT', ET, expenseUrl(t, id), { as, json });
}
async function patchExpense(t: string, id: string, json: unknown, as = OWNER): Promise<Response> {
  return call('PATCH', ET, expenseUrl(t, id), { as, json });
}
async function deleteExpense(t: string, id: string, expectedVersion: number | null, as = OWNER): Promise<Response> {
  const q = expectedVersion === null ? '' : `?expectedVersion=${expectedVersion}`;
  return call('DELETE', ET, expenseUrl(t, id) + q, { as });
}

describe('支出：新增', () => {
  const T = 'led-expenses';
  let ids: { owner: string; member: string; viewer: string };
  beforeAll(async () => {
    await newTrip(T, { travel: ['JPY', 'USD'] });
    const l = await ledger(T);
    ids = { owner: l.members[0]!.id, member: l.members[1]!.id, viewer: l.members[2]!.id };
  });

  it('均分、只勾部分人：201、version 1、記下建立者；被引用的自動帶入成員這時才存起來', async () => {
    const body = good(S.ExpenseCreate, {
      currency: 'JPY', amount: 4800, payerId: ids.owner, splitMethod: 'equal',
      splits: [{ memberId: ids.owner }, { memberId: ids.member }], title: '一蘭拉麵', date: '2027-03-02', category: 'food', note: null,
    });
    const res = await putExpense(T, uuid(100), body, MEMBER);
    expect(res.status).toBe(201);
    const e = await res.json() as ExpenseBody;
    expectContract(S.Expense, e);
    expect(e).toMatchObject({
      id: uuid(100), currency: 'JPY', amount: 4800, payerId: ids.owner, splitMethod: 'equal', title: '一蘭拉麵', date: '2027-03-02', category: 'food',
      createdBy: userIdFor(MEMBER), updatedBy: userIdFor(MEMBER), createdByBot: null, updatedByBot: null, version: 1,
    });
    const l = await ledger(T);
    expect(l.expenses.map((x) => x.id)).toEqual([uuid(100)]);
    expect(l.members.map((m) => [m.name, m.version])).toEqual([['阿東', 1], ['小美', 1], ['老王', 0]]);
  });

  it('同 id 重送回 200 與目前那筆；id 已存在於其他行程回 404', async () => {
    const res = await putExpense(T, uuid(100), { currency: 'USD', amount: 1, payerId: ids.viewer, splitMethod: 'equal', splits: [{ memberId: ids.viewer }], date: '2027-03-01' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ currency: 'JPY', amount: 4800, version: 1 });
    const O = 'led-expenses-other';
    await newTrip(O);
    const oid = (await ledger(O)).members[0]!.id;
    expect((await putExpense(O, uuid(100), { currency: 'TWD', amount: 1, payerId: oid, splitMethod: 'equal', splits: [{ memberId: oid }], date: '2027-03-01' })).status).toBe(404);
  });

  it('指定金額、百分比（萬分比）、份數都能記；金額以最小單位整數存（USD 12.34 → 1234）', async () => {
    const cases = [
      { splitMethod: 'exact', currency: 'USD', amount: 1234, splits: [{ memberId: ids.owner, value: 1000 }, { memberId: ids.viewer, value: 234 }] },
      { splitMethod: 'percent', currency: 'TWD', amount: 999, splits: [{ memberId: ids.owner, value: 3333 }, { memberId: ids.member, value: 6667 }] },
      { splitMethod: 'shares', currency: 'JPY', amount: 1000, splits: [{ memberId: ids.owner, value: 3 }, { memberId: ids.member, value: 1 }] },
    ];
    for (const [i, c] of cases.entries()) {
      const res = await putExpense(T, uuid(101 + i), good(S.ExpenseCreate, { payerId: ids.member, date: '2027-03-01', ...c }));
      expect(res.status, c.splitMethod).toBe(201);
      expect(await res.json()).toMatchObject(c);
    }
  });

  it('違反分帳規則 → 400 DATA_VALIDATION 並帶 reason', async () => {
    const base = { currency: 'JPY', amount: 1000, payerId: ids.owner, splitMethod: 'equal', splits: [{ memberId: ids.owner }], date: '2027-03-01' };
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ currency: 'EUR' }, 'CURRENCY_NOT_ALLOWED'],
      [{ amount: 0 }, 'AMOUNT_INVALID'],
      [{ amount: 12.5 }, 'AMOUNT_INVALID'],
      [{ payerId: uuid(999) }, 'PAYER_UNKNOWN'],
      [{ splitMethod: 'random' }, 'SPLIT_METHOD_INVALID'],
      [{ splits: [] }, 'SPLIT_EMPTY'],
      [{ splits: [{ memberId: uuid(999) }] }, 'SPLIT_MEMBER_UNKNOWN'],
      [{ splits: [{ memberId: ids.owner }, { memberId: ids.owner }] }, 'SPLIT_MEMBER_DUPLICATE'],
      [{ splitMethod: 'shares', splits: [{ memberId: ids.owner, value: 0 }] }, 'SPLIT_VALUE_INVALID'],
      [{ splitMethod: 'exact', splits: [{ memberId: ids.owner, value: 999 }] }, 'SPLIT_SUM_MISMATCH'],
      [{ splitMethod: 'percent', splits: [{ memberId: ids.owner, value: 9999 }] }, 'SPLIT_SUM_MISMATCH'],
    ];
    for (const [patch, reason] of cases) {
      const res = await putExpense(T, uuid(200), { ...base, ...patch });
      expect(res.status, reason).toBe(400);
      const b = await res.json();
      expectContract(S.ExpenseInvalidError, b);
      expect(b, reason).toMatchObject({ error: { code: 'DATA_VALIDATION', reason } });
    }
    expect((await ledger(T)).expenses.some((e) => e.id === uuid(200))).toBe(false);
  });

  it('欄位格式不符 → 400 DATA_VALIDATION', async () => {
    const base = { currency: 'JPY', amount: 1000, payerId: ids.owner, splitMethod: 'equal', splits: [{ memberId: ids.owner }], date: '2027-03-01' };
    for (const patch of [
      { currency: 'BTC' }, { amount: '1000' }, { payerId: 1 }, { splits: 'all' }, { splits: [{ memberId: 1 }] }, { splits: [{ memberId: ids.owner, value: '1' }] },
      { date: '2027/03/01' }, { date: '2027-02-30' }, { category: 'drinks' }, { title: 'x'.repeat(101) }, { note: 1 },
    ]) {
      const res = await putExpense(T, uuid(201), { ...base, ...patch });
      expect(res.status, JSON.stringify(patch)).toBe(400);
      const b = await res.json() as { error: { code: string } };
      expectContract(ApiError, b);
      expect(b.error.code, JSON.stringify(patch)).toBe('DATA_VALIDATION');
    }
    for (const missing of ['currency', 'amount', 'payerId', 'splitMethod', 'splits', 'date']) {
      const body: Record<string, unknown> = { ...base };
      delete body[missing];
      bad(S.ExpenseCreate, body);
      expect((await putExpense(T, uuid(201), body)).status, missing).toBe(400);
    }
    expect((await putExpense(T, 'nope', base)).status).toBe(400);
  });

  it('日期必填：沒帶 date、date 是 null 或空字串 → 400 DATA_VALIDATION，不會建立', async () => {
    const base = { currency: 'JPY', amount: 1000, payerId: ids.owner, splitMethod: 'equal', splits: [{ memberId: ids.owner }] };
    for (const body of [base, { ...base, date: null }, { ...base, date: '' }]) {
      bad(S.ExpenseCreate, body);
      const res = await putExpense(T, uuid(203), body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      const b = await res.json() as { error: { code: string; detail?: string } };
      expectContract(ApiError, b);
      expect(b.error.code).toBe('DATA_VALIDATION');
      expect(b.error.detail).toContain('date');
    }
    expect((await ledger(T)).expenses.some((e) => e.id === uuid(203))).toBe(false);
  });

  it('viewer、非成員、只有 trips:read 的憑證不能新增（403）；匿名 401', async () => {
    const body = { currency: 'JPY', amount: 1000, payerId: ids.owner, splitMethod: 'equal', splits: [{ memberId: ids.owner }], date: '2027-03-01' };
    for (const who of [VIEWER, STRANGER]) {
      const res = await putExpense(T, uuid(202), body, who);
      expect(res.status, who).toBe(403);
      expectContract(ApiError, await res.json());
    }
    expect((await call('PUT', ET, expenseUrl(T, uuid(202)), { as: OWNER, scopes: ['trips:read'], json: body })).status).toBe(403);
    expect((await call('PUT', ET, expenseUrl(T, uuid(202)), { json: body })).status).toBe(401);
  });

  it('整本讀取依日期、建立時間排序', async () => {
    const O = 'led-expenses-order';
    await newTrip(O);
    const m = (await ledger(O)).members[0]!.id;
    const add = (n: number, date: string) => putExpense(O, uuid(n), { currency: 'TWD', amount: 100, payerId: m, splitMethod: 'equal', splits: [{ memberId: m }], date });
    for (const [n, d] of [[301, '2027-03-09'], [302, '2027-03-05'], [303, '2027-03-01'], [304, '2027-03-05']] as const) expect((await add(n, d)).status).toBe(201);
    expect((await ledger(O)).expenses.map((e) => e.id)).toEqual([uuid(303), uuid(302), uuid(304), uuid(301)]);
  });
});

describe('支出：修改與刪除', () => {
  const T = 'led-expenses-edit';
  let a: string;
  let b: string;
  beforeAll(async () => {
    await newTrip(T, { travel: ['JPY'] });
    const l = await ledger(T);
    a = l.members[0]!.id;
    b = l.members[1]!.id;
    expect((await putExpense(T, uuid(400), { currency: 'JPY', amount: 3000, payerId: a, splitMethod: 'equal', splits: [{ memberId: a }, { memberId: b }], title: '晚餐', date: '2027-03-01' })).status).toBe(201);
  });

  it('PATCH 只改送出的欄位，記下最後修改者，version 加 1', async () => {
    const res = await patchExpense(T, uuid(400), good(S.ExpensePatch, { expectedVersion: 1, title: '燒肉晚餐', category: 'food' }), MEMBER);
    expect(res.status).toBe(200);
    const e = await res.json() as ExpenseBody;
    expectContract(S.Expense, e);
    expect(e).toMatchObject({ title: '燒肉晚餐', category: 'food', amount: 3000, createdBy: userIdFor(OWNER), updatedBy: userIdFor(MEMBER), version: 2 });
  });

  it('驗證以修改後的整筆為準：改成指定金額但加總不符 → 400', async () => {
    const res = await patchExpense(T, uuid(400), { expectedVersion: 2, splitMethod: 'exact', splits: [{ memberId: a, value: 1000 }, { memberId: b, value: 1000 }] });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: 'DATA_VALIDATION', reason: 'SPLIT_SUM_MISMATCH' } });
    const ok = await patchExpense(T, uuid(400), { expectedVersion: 2, amount: 2000, splitMethod: 'exact', splits: [{ memberId: a, value: 1000 }, { memberId: b, value: 1000 }] });
    expect(ok.status).toBe(200);
  });

  it('expectedVersion 不符 → 409 STALE_ENTRY 並帶目前那筆；缺 expectedVersion 或沒有可改的欄位 → 400；不存在 → 404', async () => {
    const stale = await patchExpense(T, uuid(400), { expectedVersion: 1, title: '舊版' });
    expect(stale.status).toBe(409);
    const sb = await stale.json();
    expectContract(S.ExpenseStaleError, sb);
    expect(sb).toMatchObject({ error: { code: 'STALE_ENTRY', current: { id: uuid(400), title: '燒肉晚餐', version: 3 } } });
    for (const body of [{ title: 'x' }, { expectedVersion: 3 }, { expectedVersion: 0, title: 'x' }, { expectedVersion: 3, date: null }]) {
      expect((await patchExpense(T, uuid(400), body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await patchExpense(T, uuid(499), { expectedVersion: 1, title: 'x' })).status).toBe(404);
    expect((await patchExpense(T, uuid(400), { expectedVersion: 3, title: 'x' }, VIEWER)).status).toBe(403);
  });

  it('被支出引用的分帳成員不能刪除（409 EXPENSE_MEMBER_IN_USE）', async () => {
    const res = await deleteMember(T, b, 1);
    expect(res.status).toBe(409);
    const body = await res.json() as { error: { code: string } };
    expectContract(ApiError, body);
    expect(body.error.code).toBe('EXPENSE_MEMBER_IN_USE');
  });

  it('DELETE 帶 expectedVersion（query）；不符 409 帶目前那筆；viewer 403；刪除後 404、成員可以刪了', async () => {
    const stale = await deleteExpense(T, uuid(400), 1);
    expect(stale.status).toBe(409);
    expectContract(S.ExpenseStaleError, await stale.json());
    expect((await deleteExpense(T, uuid(400), null)).status).toBe(400);
    expect((await deleteExpense(T, uuid(400), 3, VIEWER)).status).toBe(403);
    expect((await call('DELETE', ET, expenseUrl(T, uuid(400)) + '?expectedVersion=3')).status).toBe(401);
    const res = await deleteExpense(T, uuid(400), 3, MEMBER);
    expect(res.status).toBe(200);
    const body = await res.json();
    expectContract(S.ExpenseDeleted, body);
    expect(body).toEqual({ id: uuid(400), deleted: true });
    expect((await deleteExpense(T, uuid(400), 3)).status).toBe(404);
    expect((await ledger(T)).expenses).toEqual([]);
    expect((await deleteMember(T, b, 1)).status).toBe(200);
  });
});

describe('帳號刪除', () => {
  it('companion 刪除帳號後，owner 的帳本還在、對應被取消', async () => {
    const { eraseUserAccount } = await import('../../src/lib/erasure');
    const C = 'led-erase-companion@test.com';
    const T = 'led-erase';
    await addUser(C, '要走的人');
    await newTrip(T);
    await setRole(T, C, 'member');
    const cid = (await ledger(T, C)).myMemberId!;
    const oid = (await ledger(T)).myMemberId!;
    expect((await putExpense(T, uuid(500), { currency: 'TWD', amount: 300, payerId: cid, splitMethod: 'equal', splits: [{ memberId: cid }, { memberId: oid }], date: '2027-03-01' }, C)).status).toBe(201);
    await eraseUserAccount(db, userIdFor(C));
    const l = await ledger(T);
    expect(l.members.find((m) => m.id === cid)).toMatchObject({ name: '要走的人', userId: null });
    expect(l.expenses.find((e) => e.id === uuid(500))).toMatchObject({ payerId: cid, createdBy: null, updatedBy: null });
  });
});

describe('未登入', () => {
  it('所有寫入路由：匿名 401', async () => {
    for (const [method, tmpl, url] of [
      ['PATCH', MT, memberUrl(TRIP, uuid(900))], ['PATCH', ET, expenseUrl(TRIP, uuid(900))], ['PUT', MT, memberUrl(TRIP, uuid(900))], ['PUT', ET, expenseUrl(TRIP, uuid(900))],
    ] as const) {
      const res = await call(method, tmpl, url, { json: { expectedVersion: 1, name: 'x' } });
      expect(res.status, `${method} ${url}`).toBe(401);
      expectContract(ApiError, await res.json());
    }
  });
});

type Op = { requestBody?: unknown; security?: unknown[]; parameters?: Array<{ name: string; in: string }>; responses?: Record<string, { content?: unknown }> };
const EXPECTED = [
  { method: 'get', path: LT, body: false },
  { method: 'put', path: MT, body: true },
  { method: 'patch', path: MT, body: true },
  { method: 'delete', path: MT, body: false },
  { method: 'put', path: ET, body: true },
  { method: 'patch', path: ET, body: true },
  { method: 'delete', path: ET, body: false },
];

describe('/openapi.json 對帳本有完整文件', () => {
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
