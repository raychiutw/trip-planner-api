/**
 * 請求內容是合法 JSON 但不是物件（null、數字、陣列）時，所有寫入端點都不能回 500（#194）。
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { createApp } from '../../src/app';
import { createTestDb, disposeMiniflare } from './setup';
import { getDayId, mockEnv, seedEntry, seedEntryAlternate, seedPoi, seedTrip, seedUser } from './helpers';
import { sessionFor } from './account-session-helper';
import { createApi, type Api } from './http';
import { serviceToken } from './service-token';

const OWNER = 'owner@non-object.test';
const TRIP = 'non-object-body';
const BODIES = [null, 1, 'x', []] as const;

let db: D1Database;
let api: Api;
let params: Record<string, string>;

beforeAll(async () => {
  db = await createTestDb();
  api = createApi({ env: mockEnv(db) });
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 503 })));
  await seedUser(db, OWNER);
  await seedTrip(db, { id: TRIP, owner: OWNER, days: 2 });
  const dayId = await getDayId(db, TRIP, 1);
  const eid = await seedEntry(db, dayId);
  const poiId = await seedPoi(db);
  await seedEntryAlternate(db, { entryId: eid, poiId });
  const eid2 = await seedEntry(db, dayId, { sortOrder: 2 });
  await db.prepare('INSERT INTO trip_segments (id, trip_id, from_entry_id, to_entry_id, mode) VALUES (1, ?, ?, ?, ?)').bind(TRIP, eid, eid2, 'driving').run();
  for (const table of ['trip_flights', 'trip_lodgings', 'trip_reservations', 'trip_pretrip_notes', 'trip_emergency_contacts']) await db.prepare(`INSERT INTO ${table} (id, trip_id) VALUES (1, ?)`).bind(TRIP).run();
  params = { id: TRIP, num: '1', eid: String(eid), poiId: String(poiId), sid: '1', rowId: '1', aid: '1', shareId: '1', client_id: 'c', expenseId: crypto.randomUUID(), repaymentId: crypto.randomUUID(), memberId: crypto.randomUUID(), section: 'flights', token: 't' };
});
afterEach(async () => { await db.prepare('DELETE FROM rate_limit_buckets').run(); });
afterAll(async () => { vi.unstubAllGlobals(); await disposeMiniflare(); });

const SCOPES = ['openid', 'profile', 'email', 'trips:read', 'trips:write'];
const credential = async (path: string) => (path.startsWith('/api/admin/')
  ? serviceToken(db, ['ops:maps', 'ops:poi'])
  : path.startsWith('/api/pois/:id')
    ? serviceToken(db, ['ops:poi'])
    : (await sessionFor(db, OWNER, undefined, { scopes: SCOPES })).bearer);

const routes = [...new Map(createApp().routes
  .filter((r) => ['POST', 'PUT', 'PATCH'].includes(r.method) && r.path.startsWith('/api/'))
  .map((r) => [`${r.method} ${r.path}`, r])).values()];

const invalid = async (res: Response) => {
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: { code: string } }).error.code).toBe('DATA_VALIDATION');
};

describe('請求內容不是 JSON 物件', () => {
  it.each(routes.map((r) => [r.method, r.path]))('%s %s 不回 500', async (method, path) => {
    const url = path.replace(/:(\w+)/g, (_, name: string) => (path.startsWith('/api/pois/') && name === 'id' ? params.poiId! : params[name] ?? name));
    for (const json of BODIES) {
      const res = await api.request(method, url, { bearer: await credential(path), json });
      expect(res.status, `內容 ${JSON.stringify(json)}`).not.toBe(500);
      if (path !== '/api/oauth/revoke') expect(res.status, '憑證要有效，才會走到讀取內容').not.toBe(401);
    }
  });

  it.each([
    ['POST', '/api/trips'],
    ['PUT', `/api/trips/${TRIP}`],
    ['POST', `/api/trips/${TRIP}/days`],
    ['POST', `/api/trips/${TRIP}/days/shift`],
    ['POST', `/api/trips/${TRIP}/shares`],
    ['PATCH', `/api/trips/${TRIP}/notes/flights/1`],
    ['POST', '/api/permissions'],
    ['PATCH', '/api/account/profile'],
    ['DELETE', '/api/account'],
    ['POST', '/api/oauth/signup'],
  ])('%s %s 回 400 DATA_VALIDATION', async (method, url) => {
    for (const json of BODIES) await invalid(await api.request(method, url, { bearer: await credential(url), json }));
  });

  it('內容可省略的端點：沒帶內容時行為不變', async () => {
    const bearer = await credential('/api/trips');
    expect((await api.request('POST', `/api/trips/${TRIP}/shares`, { bearer })).status).toBeLessThan(300);
    const lock = await api.request('POST', '/api/admin/maps-lock', { bearer: await credential('/api/admin/maps-lock') });
    expect(lock.status).toBe(200);
  });

  it('撤銷權杖：JSON null 回 OAuth 格式的 invalid_request', async () => {
    const res = await api.request('POST', '/api/oauth/revoke', { json: null });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'invalid_request' });
  });
});
