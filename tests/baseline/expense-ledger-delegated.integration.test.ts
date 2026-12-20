import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createTestDb, disposeMiniflare } from './setup';
import { mockAuth, mockEnv, seedTrip, seedUser, userIdFor } from './helpers';
import { callHandler, type LegacyHandlerFn } from '../../src/mcp/call-handler';
import { onRequestGet as ledgerGet } from '../../src/routes/handlers/trips/@id/ledger';
import * as expenses from '../../src/routes/handlers/trips/@id/expenses/@expenseId';
import * as members from '../../src/routes/handlers/trips/@id/expense-members/@memberId';
import * as repayments from '../../src/routes/handlers/trips/@id/repayments/@repaymentId';
import * as settings from '../../src/routes/handlers/trips/@id/expense-settings';
import type { AuthData, TripRange } from '../../src/env';

const OWNER = 'led-bot-owner@test.com';
const VIEWER = 'led-bot-viewer@test.com';
const STRANGER = 'led-bot-stranger@test.com';
const TRIP = 'led-bot-trip';
const PUB = 'led-bot-pub';
const EID = '00000000-0000-4000-8000-00000000b001';

let db: D1Database;

const bot = (email: string, scopes: string[], tripRange: TripRange = { kind: 'all' }): AuthData =>
  mockAuth({ email, userId: userIdFor(email), scopes, delegated: { kind: 'access_token', credentialId: 'pat-ledger', tripRange, name: 'MuseBot' } });

async function run(handler: LegacyHandlerFn, auth: AuthData, method: 'GET' | 'PUT' | 'PATCH' | 'DELETE', path: string, params: Record<string, string>, body?: unknown, query?: Record<string, string>) {
  const env = mockEnv(db);
  const res = await callHandler(handler, { auth, env, request: new Request('https://test.com/mcp'), waitUntil: () => {} }, { method, path, params, body, query });
  return { status: res.status, body: await res.json() as Record<string, any> };
}

const readLedger = (auth: AuthData, trip = TRIP) => run(ledgerGet as LegacyHandlerFn, auth, 'GET', `/api/trips/${trip}/ledger`, { id: trip });

beforeAll(async () => {
  db = await createTestDb();
  await seedTrip(db, { id: TRIP, owner: OWNER, published: 0 });
  await seedTrip(db, { id: PUB, owner: OWNER, published: 1 });
  for (const email of [VIEWER, STRANGER]) await seedUser(db, email);
  await db.prepare('INSERT INTO trip_permissions (user_id, trip_id, role) VALUES (?, ?, ?)').bind(userIdFor(VIEWER), TRIP, 'viewer').run();
});

afterAll(async () => {
  await disposeMiniflare();
});

describe('委派憑證（Bot）讀寫帳本', () => {
  it('trips:read 讀得到整本帳但不能寫；非成員讀不到已發布行程；行程範圍外讀不到', async () => {
    const ro = await readLedger(bot(OWNER, ['trips:read']));
    expect(ro.status).toBe(200);
    expect(ro.body.canWrite).toBe(false);
    expect((await readLedger(bot(STRANGER, ['trips:read']), PUB)).status).toBe(403);
    expect((await readLedger(bot(OWNER, ['trips:read'], { kind: 'selected', tripIds: [PUB] }))).status).toBe(403);
    expect((await readLedger(bot(OWNER, ['trips:manage']))).status).toBe(403);
  });

  it('trips:write 新增與修改支出時記下 Bot 來源（名稱＋憑證 id），建立者仍是憑證的主人', async () => {
    const auth = bot(OWNER, ['trips:write']);
    const me = (await readLedger(auth)).body.myMemberId as string;
    const put = await run(expenses.onRequestPut as LegacyHandlerFn, auth, 'PUT', `/api/trips/${TRIP}/expenses/${EID}`, { id: TRIP, expenseId: EID },
      { currency: 'TWD', amount: 500, payerId: me, splitMethod: 'equal', splits: [{ memberId: me }], date: '2027-03-01' });
    expect(put.status).toBe(201);
    expect(put.body).toMatchObject({ createdBy: userIdFor(OWNER), createdByBot: { name: 'MuseBot', credentialId: 'pat-ledger' }, updatedByBot: { name: 'MuseBot', credentialId: 'pat-ledger' } });

    const human = mockAuth({ email: OWNER, userId: userIdFor(OWNER) });
    const patch = await run(expenses.onRequestPatch as LegacyHandlerFn, human, 'PATCH', `/api/trips/${TRIP}/expenses/${EID}`, { id: TRIP, expenseId: EID }, { expectedVersion: 1, title: '人工改' });
    expect(patch.status).toBe(200);
    expect(patch.body).toMatchObject({ createdByBot: { name: 'MuseBot' }, updatedByBot: null, updatedBy: userIdFor(OWNER) });
  });

  it('viewer 的 Bot 即使有 trips:write 也寫不了', async () => {
    const auth = bot(VIEWER, ['trips:write']);
    const res = await run(members.onRequestPut as LegacyHandlerFn, auth, 'PUT', `/api/trips/${TRIP}/expense-members/00000000-0000-4000-8000-00000000b002`,
      { id: TRIP, memberId: '00000000-0000-4000-8000-00000000b002' }, { name: 'x' });
    expect(res.status).toBe(403);
  });

  it('刪除需要 trips:delete：只有 trips:write 的 Bot 刪不了，有 trips:delete 才行', async () => {
    const path = `/api/trips/${TRIP}/expenses/${EID}`;
    const params = { id: TRIP, expenseId: EID };
    const denied = await run(expenses.onRequestDelete as LegacyHandlerFn, bot(OWNER, ['trips:write']), 'DELETE', path, params, undefined, { expectedVersion: '2' });
    expect(denied.status).toBe(403);
    const ok = await run(expenses.onRequestDelete as LegacyHandlerFn, bot(OWNER, ['trips:delete']), 'DELETE', path, params, undefined, { expectedVersion: '2' });
    expect(ok.status).toBe(200);
  });

  it('還款：trips:write 新增時記下 Bot 來源；刪除需要 trips:delete', async () => {
    const RID = '00000000-0000-4000-8000-00000000b003';
    const path = `/api/trips/${TRIP}/repayments/${RID}`;
    const params = { id: TRIP, repaymentId: RID };
    const l = (await readLedger(bot(OWNER, ['trips:read']))).body;
    const other = (l.members as Array<{ id: string }>).find((m) => m.id !== l.myMemberId)!.id;
    const put = await run(repayments.onRequestPut as LegacyHandlerFn, bot(OWNER, ['trips:write']), 'PUT', path, params,
      { currency: 'TWD', amount: 300, fromId: other, toId: l.myMemberId, date: '2027-03-01' });
    expect(put.status).toBe(201);
    expect(put.body).toMatchObject({ createdBy: userIdFor(OWNER), createdByBot: { name: 'MuseBot', credentialId: 'pat-ledger' }, updatedByBot: { name: 'MuseBot', credentialId: 'pat-ledger' } });
    const denied = await run(repayments.onRequestDelete as LegacyHandlerFn, bot(OWNER, ['trips:write']), 'DELETE', path, params, undefined, { expectedVersion: '1' });
    expect(denied.status).toBe(403);
    const ok = await run(repayments.onRequestDelete as LegacyHandlerFn, bot(OWNER, ['trips:delete']), 'DELETE', path, params, undefined, { expectedVersion: '1' });
    expect(ok.status).toBe(200);
  });

  it('分帳成員：Bot 新增時記下建立與修改的 Bot 來源，人工修改後只清掉修改的那組；自動帶入的成員兩組都是 null', async () => {
    const MID = '00000000-0000-4000-8000-00000000b005';
    const path = `/api/trips/${TRIP}/expense-members/${MID}`;
    const params = { id: TRIP, memberId: MID };
    const put = await run(members.onRequestPut as LegacyHandlerFn, bot(OWNER, ['trips:write']), 'PUT', path, params, { name: '阿明' });
    expect(put.status).toBe(201);
    expect(put.body).toMatchObject({ createdByBot: { name: 'MuseBot', credentialId: 'pat-ledger' }, updatedByBot: { name: 'MuseBot', credentialId: 'pat-ledger' } });

    const human = mockAuth({ email: OWNER, userId: userIdFor(OWNER) });
    const patch = await run(members.onRequestPatch as LegacyHandlerFn, human, 'PATCH', path, params, { expectedVersion: 1, name: '阿明二號' });
    expect(patch.status).toBe(200);
    expect(patch.body).toMatchObject({ createdByBot: { name: 'MuseBot', credentialId: 'pat-ledger' }, updatedByBot: null });

    const l = (await readLedger(human)).body;
    expect(l.members.find((m: { id: string }) => m.id === MID)).toMatchObject({ createdByBot: { name: 'MuseBot' }, updatedByBot: null });
    expect((await readLedger(human, PUB)).body.members).toEqual([expect.objectContaining({ version: 0, createdByBot: null, updatedByBot: null })]);
  });

  it('分帳設定：Bot 第一次寫入記下建立與修改的 Bot 來源，人工修改後只清掉修改的那組；還沒寫過時兩組都是 null', async () => {
    const path = `/api/trips/${PUB}/expense-settings`;
    const params = { id: PUB };
    const human = mockAuth({ email: OWNER, userId: userIdFor(OWNER) });
    const before = await run(settings.onRequestGet as LegacyHandlerFn, human, 'GET', path, params);
    expect(before.body).toMatchObject({ version: 0, createdByBot: null, updatedByBot: null });

    const first = await run(settings.onRequestPatch as LegacyHandlerFn, bot(OWNER, ['trips:write']), 'PATCH', path, params, { expectedVersion: 0, travelCurrencies: ['JPY'] });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ createdByBot: { name: 'MuseBot', credentialId: 'pat-ledger' }, updatedByBot: { name: 'MuseBot', credentialId: 'pat-ledger' } });

    const second = await run(settings.onRequestPatch as LegacyHandlerFn, human, 'PATCH', path, params, { expectedVersion: 1, travelCurrencies: ['JPY', 'KRW'] });
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ createdByBot: { name: 'MuseBot' }, updatedByBot: null });
    expect((await run(settings.onRequestGet as LegacyHandlerFn, human, 'GET', path, params)).body).toMatchObject({ createdByBot: { name: 'MuseBot' }, updatedByBot: null });
  });

  it('Bot 不能幫分帳成員對應或取消對應帳號：handler 也擋（不只靠 MCP 工具的輸入欄位）', async () => {
    const MID = '00000000-0000-4000-8000-00000000b004';
    const path = `/api/trips/${TRIP}/expense-members/${MID}`;
    const params = { id: TRIP, memberId: MID };
    const auth = bot(OWNER, ['trips:write']);
    const put = await run(members.onRequestPut as LegacyHandlerFn, auth, 'PUT', path, params, { name: '老王', userId: userIdFor(VIEWER) });
    expect(put.status).toBe(403);
    expect(put.body.error.code).toBe('PERM_DENIED');
    expect((await readLedger(auth)).body.members.some((m: { id: string }) => m.id === MID)).toBe(false);

    expect((await run(members.onRequestPut as LegacyHandlerFn, auth, 'PUT', path, params, { name: '老王' })).status).toBe(201);
    for (const userId of [userIdFor(VIEWER), null]) {
      const patch = await run(members.onRequestPatch as LegacyHandlerFn, auth, 'PATCH', path, params, { expectedVersion: 1, userId });
      expect(patch.status, String(userId)).toBe(403);
    }
    const l = (await readLedger(auth)).body;
    expect(l.members.find((m: { id: string }) => m.id === MID)).toMatchObject({ userId: null, version: 1 });
    const mine = l.members.find((m: { id: string }) => m.id === l.myMemberId);
    const unlink = await run(members.onRequestPatch as LegacyHandlerFn, auth, 'PATCH', `/api/trips/${TRIP}/expense-members/${mine.id}`,
      { id: TRIP, memberId: mine.id }, { expectedVersion: mine.version, userId: null });
    expect(unlink.status).toBe(403);

    const human = mockAuth({ email: OWNER, userId: userIdFor(OWNER) });
    const humanUnlink = await run(members.onRequestPatch as LegacyHandlerFn, human, 'PATCH', `/api/trips/${TRIP}/expense-members/${mine.id}`,
      { id: TRIP, memberId: mine.id }, { expectedVersion: mine.version, userId: null });
    expect(humanUnlink.status).toBe(200);
    expect(humanUnlink.body.userId).toBeNull();
  });
});
