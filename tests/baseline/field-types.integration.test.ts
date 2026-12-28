/**
 * 欄位型別不對時，所有寫入端點都不能回 5xx（#196）。
 * 每個端點給一份有效內容，逐一把其中一個欄位（含巢狀）換成別的型別。
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { createApp } from '../../src/app';
import { createTestDb, disposeMiniflare } from './setup';
import { getDayId, mockEnv, seedEntry, seedEntryAlternate, seedPoi, seedTrip, seedUser } from './helpers';
import { sessionFor } from './account-session-helper';
import { createApi, type Api } from './http';
import { serviceToken } from './service-token';

const OWNER = 'owner@field-types.test';
const WRONG = [1, true, 'x', {}, [], null] as const;
const SCOPES = ['openid', 'profile', 'email', 'trips:read', 'trips:write', 'favorites:read', 'favorites:write'];
const NOTE_TABLES = ['trip_flights', 'trip_lodgings', 'trip_reservations', 'trip_pretrip_notes', 'trip_emergency_contacts'];
const VERSIONED = [...NOTE_TABLES, 'trip_days', 'trip_segments', 'trip_expense_members', 'trip_expenses', 'trip_expense_repayments', 'trip_expense_settings'];

type Json = Record<string, unknown>;
interface Fixture { trip: string; day: number; eid: number; eid2: number; poi: number; alt: number; fresh: number; member: string; member2: string; expense: string; repayment: string; sid: number; share: number; fav: number; app: string; notes: Record<string, number> }

let db: D1Database;
let api: Api;
let ownerId: string;
let bearer: string;

async function fixture(): Promise<Fixture> {
  const trip = `types-${crypto.randomUUID().slice(0, 8)}`;
  await seedTrip(db, { id: trip, owner: OWNER, days: 2 });
  const day = await getDayId(db, trip, 1);
  const [poi, alt, fresh] = await Promise.all(['a', 'b', 'c'].map((n) => seedPoi(db, { name: `${trip}-${n}` }))) as [number, number, number];
  const eid = await seedEntry(db, day, { poiId: poi });
  await seedEntryAlternate(db, { entryId: eid, poiId: alt });
  const eid2 = await seedEntry(db, day, { sortOrder: 2, poiId: alt });
  const id = async (sql: string, ...v: unknown[]) => (await db.prepare(`${sql} RETURNING id`).bind(...v).first<{ id: number }>())!.id;
  const sid = await id('INSERT INTO trip_segments (trip_id, from_entry_id, to_entry_id, mode) VALUES (?, ?, ?, ?)', trip, eid, eid2, 'driving');
  const share = await id("INSERT INTO trip_shares (trip_id, token_hash, visible_sections, created_by) VALUES (?, ?, '[]', ?)", trip, trip, ownerId);
  const fav = await id('INSERT INTO poi_favorites (user_id, poi_id) VALUES (?, ?)', ownerId, alt);
  const noteIds: Record<string, number> = {};
  for (const t of NOTE_TABLES) noteIds[t] = await id(`INSERT INTO ${t} (trip_id) VALUES (?)`, trip);
  const app = `tp_${trip}`;
  await db.prepare("INSERT INTO client_apps (client_id, client_type, app_name, redirect_uris, allowed_scopes, owner_user_id, status) VALUES (?, 'public', 'App', '[]', '[]', ?, 'active')").bind(app, ownerId).run();
  const f = { trip, day, eid, eid2, poi, alt, fresh, sid, share, fav, app, notes: noteIds, member: crypto.randomUUID(), member2: crypto.randomUUID(), expense: crypto.randomUUID(), repayment: crypto.randomUUID() };
  const put = async (path: string, json: Json) => expect((await api.request('PUT', `/api/trips/${trip}/${path}`, { bearer, json })).status, path).toBe(201);
  const base = `/api/trips/${trip}`;
  expect((await api.request('PATCH', `${base}/expense-settings`, { bearer, json: { homeCurrency: 'TWD', travelCurrencies: ['JPY'], settlementCurrency: 'TWD', expectedVersion: 0 } })).status).toBe(200);
  await put(`expense-members/${f.member}`, { name: 'm1' });
  await put(`expense-members/${f.member2}`, { name: 'm2' });
  await put(`expenses/${f.expense}`, expense(f));
  await put(`repayments/${f.repayment}`, repayment(f));
  return f;
}

const expense = (f: Fixture): Json => ({ title: 't', currency: 'TWD', amount: 100, payerId: f.member, splitMethod: 'equal', splits: [{ memberId: f.member, value: 1 }], date: '2026-04-01', category: 'food', note: 'n' });
const repayment = (f: Fixture): Json => ({ fromId: f.member, toId: f.member2, currency: 'TWD', amount: 100, date: '2026-04-01', note: 'n' });

beforeAll(async () => {
  db = await createTestDb();
  api = createApi({ env: mockEnv(db, { SESSION_SECRET: 'field-types-secret-0123456789abcdef', GOOGLE_MAPS_API_KEY: 'k' }) });
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })));
  ownerId = await seedUser(db, OWNER);
  await db.prepare("UPDATE users SET email_verified_at = '2026-01-01' WHERE id = ?").bind(ownerId).run();
  bearer = (await sessionFor(db, OWNER, undefined, { scopes: SCOPES })).bearer;
});
afterAll(async () => { vi.unstubAllGlobals(); await disposeMiniflare(); });

const credential = async (path: string) => (path.startsWith('/api/admin/')
  ? serviceToken(db, ['ops:maps', 'ops:poi'])
  : path.startsWith('/api/pois/:id')
    ? serviceToken(db, ['ops:poi'])
    : (await sessionFor(db, OWNER, undefined, { scopes: SCOPES })).bearer);

const poiFields = { name: 'P', type: 'restaurant', description: 'd', lat: 1, lng: 2, rating: 4, category: 'c', address: 'a', country: 'JP', source: 'google', place_id: 'p' };
const flight = { sort_order: 1, airline: 'a', flight_no: 'n', cabin_class: 'c', depart_airport: 'd', arrive_airport: 'a', depart_at: '2026-04-01T10:00', arrive_at: '2026-04-01T12:00', note: 'n' };
const lodging = { sort_order: 1, name: 'n', address: 'a', check_in_at: '2026-04-01', check_out_at: '2026-04-02', booking_no: 'b', phone: 'p', note: 'n' };
const reservation = { sort_order: 1, kind: 'restaurant', title: 't', reserved_at: '2026-04-01T10:00', party_size: 2, reservation_no: 'r', phone: 'p', note: 'n' };
const pretrip = { sort_order: 1, section: 's', title: 't', content: 'c', ai_source: null };
const emergency = { sort_order: 1, name: 'n', relationship: 'r', phone: 'p', email: 'e', kind: 'personal' };
const notes = { flights: flight, lodgings: lodging, reservations: reservation, pretrip, emergency } as const;
const app = { app_name: 'My App', app_description: 'd', homepage_url: 'https://a.test', redirect_uris: ['https://a.test/cb'], allowed_scopes: ['openid'] };
const version = { expectedVersion: 1 };
const soon = Date.now() + 86_400_000;

const N = '/api/trips/:id';
const E = `${N}/entries/:eid`;
const bodies = (ids: Fixture): Record<string, Json> => ({
  'POST /api/reports': { tripId: ids.trip, url: 'u', errorCode: 'c', errorMessage: 'm', userAgent: 'a', context: 'c' },
  'POST /api/trips': { name: 'n', startDate: '2026-04-01', endDate: '2026-04-02', title: 't', description: 'd', lang: 'ja', data_source: 'manual', countries: 'JP', destination_countries: 'JP', published: 0, destinations: [{ name: 'd', lat: 1, lng: 2, day_quota: 1, sub_areas: ['a'], country: 'JP' }] },
  'POST /api/trips/import': { schemaVersion: 1, meta: { name: 'n', title: 't', description: 'd', countries: 'JP', lang: 'ja' }, destinations: [{ name: 'd', lat: 1, lng: 2, subAreas: ['a'] }], days: [{ dayNum: 1, date: '2026-04-01', dayOfWeek: '三', label: 'l', timeline: [{ sortOrder: 1, startTime: '10:00', description: 'd', stopPois: [{ name: 'p', type: 'restaurant', lat: 1, lng: 2, rating: 4, note: 'n' }] }] }], segments: [{ fromIndex: 0, toIndex: 1, mode: 'driving', min: 5 }], notes: { flights: [{ airline: 'a', note: 'n' }] } },
  [`PUT ${N}`]: { name: 'n', title: 't', description: 'd', lang: 'ja', data_source: 'manual', countries: 'JP', destination_countries: 'JP', published: 1, destinations: [{ name: 'd', lat: 1, lng: 2, day_quota: 1, sub_areas: ['a'], country: 'JP' }], ...version },
  'POST /api/poi-favorites': { poiId: ids.fresh, note: 'n' },
  'POST /api/poi-favorites/:id/add-to-trip': { tripId: ids.trip, dayNum: 2, startTime: '10:00', endTime: '11:00' },
  'POST /api/permissions': { email: 'friend@field-types.test', tripId: ids.trip, role: 'viewer' },
  'PATCH /api/permissions/:id': { role: 'viewer' },
  'POST /api/invitations/accept': { token: 't' },
  'POST /api/invitations/revoke': { tripId: ids.trip, email: 'friend@field-types.test' },
  'POST /api/oauth/signup': { email: 'new@field-types.test', password: 'long-enough-password', displayName: 'n', invitationToken: 't', privacyConsent: true },
  'POST /api/oauth/send-verification': { email: OWNER },
  'POST /api/oauth/forgot-password': { email: OWNER },
  'POST /api/oauth/reset-password': { token: 't', password: 'long-enough-password' },
  'POST /api/oauth/verify': { token: 't' },
  'POST /api/dev/apps': { ...app, client_type: 'public' },
  'PATCH /api/dev/apps/:client_id': { ...app, app_logo_url: 'https://a.test/l.png' },
  'POST /api/admin/maps-lock': { reason: 'r' },
  'POST /api/pois/find-or-create': poiFields,
  'PATCH /api/pois/:id': { ...poiFields, name: `${ids.trip}-new`, type: undefined, tripId: ids.trip, note: 'n', phone: 'p', email: 'e', website: 'w', hours: 'h', price: 'p', osm_id: 1, osm_type: 'node', wikidata_id: 'w', cuisine: 'c', data_source: 'manual', status: 'active', status_reason: 'r', status_checked_at: '2026-04-01', last_refreshed_at: '2026-04-01' },
  'POST /api/places/autocomplete': { q: 'tokyo', sessionToken: 's', regionCode: 'jp' },
  [`POST ${N}/days`]: { position: 'insert', date: '2026-05-01', ...version },
  [`POST ${N}/days/shift`]: { startDate: '2026-04-01', ...version },
  [`PUT ${N}/days/:num`]: { date: '2026-04-01', dayOfWeek: '三', label: 'l', expectedDayVersion: 1, timeline: [
    { name: 'e', description: 'd', note: 'n', poi_type: 'restaurant', start_time: '10:00', end_time: '11:00', time: '10:00', lat: 1, lng: 2, rating: 4, travel: { type: 'car', desc: 'd', min: 5 } },
    { name: 'e2', master: { ...poiFields, name: 'm', note: 'n', reservation: 'r', reservation_url: 'https://a.test', hours: 'h', price: 'p' }, alternates: [{ ...poiFields, name: 'a' }], shopping: [{ ...poiFields, name: 's' }] },
    { name: 'e3', stopPois: [{ ...poiFields, name: 's2', poiId: ids.poi }] },
  ] },
  [`PATCH ${N}/days/:num`]: { label: 'l', ...version },
  [`POST ${N}/days/:num/entries`]: { ...poiFields, type: undefined, poi_type: 'restaurant', note: 'n', sort_order: 1, start_time: '10:00', end_time: '11:00', time: '10:00' },
  [`PATCH ${N}/entries/batch`]: { updates: [{ id: ids.eid2, sort_order: 2, day_id: ids.day, start_time: '10:00', end_time: '11:00' }] },
  [`PATCH ${E}`]: { sort_order: 1, day_id: ids.day, start_time: '10:00', end_time: '11:00', time: '10:00', description: 'd', source: 'ai', ...version },
  [`POST ${E}/copy`]: { targetDayId: ids.day, sortOrder: 5, time: '10:00' },
  [`POST ${E}/trip-pois`]: { name: 'tp', type: 'restaurant', description: 'd', note: 'n', hours: 'h', rating: 4, category: 'c', lat: 1, lng: 2, price: 'p', reservation: 'r', reservation_url: 'https://a.test' },
  [`PATCH ${E}/master`]: { poiId: ids.poi, version: '0' },
  [`POST ${E}/alternates`]: { ...poiFields, name: 'alt', entryPoisVersion: '0' },
  [`PATCH ${E}/alternates/reorder`]: { order: [ids.alt], entryPoisVersion: '0' },
  [`PUT ${E}/poi-id`]: { ...poiFields, name: 'swap', entryPoisVersion: '0' },
  [`PATCH ${E}/pois/:poiId`]: { note: 'n', poi_type: 'restaurant', reservation: 'r', reservation_url: 'https://a.test', ...version },
  [`POST ${N}/segments`]: { from_entry_id: ids.eid, to_entry_id: ids.eid2, mode: 'transit', submode: 'bus', min: 5, noTravel: false, description: 'd' },
  [`PATCH ${N}/segments/:sid`]: { mode: 'transit', submode: 'bus', min: 5, noTravel: false, description: 'd', ...version },
  [`POST ${N}/shares`]: { visibleSections: ['timeline'], label: 'l', expiresAt: soon, anonymous: true },
  [`PATCH ${N}/shares/:shareId`]: { action: 'update', visibleSections: ['timeline'], label: 'l', expiresAt: soon, anonymous: true },
  [`PUT ${N}/health-check`]: { findings: [{ severity: 'high', dimension: 'timing', title: 't', description: 'd', suggestion: 's', actionTarget: { day: 1, entryId: ids.eid } }] },
  [`PATCH ${N}/expense-settings`]: { homeCurrency: 'TWD', travelCurrencies: ['JPY'], settlementCurrency: 'TWD', rates: { JPY: '0.2' }, ...version },
  [`PUT ${N}/expense-members/:memberId`]: { name: 'm', userId: null, defaultIncluded: true, defaultShares: 1, sortOrder: 1 },
  [`PATCH ${N}/expense-members/:memberId`]: { name: 'm', userId: null, defaultIncluded: true, defaultShares: 1, sortOrder: 1, ...version },
  [`PUT ${N}/expenses/:expenseId`]: { ...expense(ids) },
  [`PATCH ${N}/expenses/:expenseId`]: { ...expense(ids), ...version },
  [`PUT ${N}/repayments/:repaymentId`]: { ...repayment(ids) },
  [`PATCH ${N}/repayments/:repaymentId`]: { ...repayment(ids), ...version },
  ...Object.fromEntries(Object.entries(notes).flatMap(([s, b], k) => [[`POST ${N}/notes/${s}`, b], [`PATCH ${N}/notes/${s}/:rowId`, { ...b, ...version }], [`PATCH ${N}/notes/${s}/reorder`, { items: [{ id: ids.notes[NOTE_TABLES[k]!], sortOrder: 0 }] }]])),
  [`PATCH ${N}/notes/:section/:rowId/maintenance`]: { managedBy: 'human', ...version },
  'PATCH /api/account/notifications': { tripUpdates: true, invitations: true, system: true },
  'POST /api/oauth/login': { email: OWNER, password: 'long-enough-password', client_id: 'c', code_challenge: 'a'.repeat(43), code_challenge_method: 'S256', dpop_jkt: 'a'.repeat(43), scope: 'openid' },
  'POST /api/oauth/token': { grant_type: 'refresh_token', client_id: 'c', client_secret: 's', refresh_token: 't', code: 'c', code_verifier: 'v', redirect_uri: 'https://a.test/cb', scope: 'openid' },
  'POST /api/oauth/revoke': { token: 't', client_id: 'c', client_secret: 's', token_type_hint: 'refresh_token' },
  'POST /api/oauth/authorize/requests/:id/intent': { intent: 'enable' },
  'POST /api/oauth/authorize/requests/:id/approve': { scopes: ['trips:read'], trip_range: { kind: 'selected', tripIds: [ids.trip] } },
  'PATCH /api/account/profile': { displayName: 'n' },
  'POST /api/account/password': { current_password: 'c', new_password: 'n', revoke_access_tokens: false },
  'POST /api/account/access-tokens': { name: 'n', scopes: ['trips:read'], tripRange: { kind: 'selected', tripIds: [ids.trip] }, expiresInDays: 30 },
});

const routes = [...new Set(createApp().routes
  .filter((r) => ['POST', 'PUT', 'PATCH'].includes(r.method) && r.path.startsWith('/api/'))
  .map((r) => `${r.method} ${r.path}`))];

function* mutations(value: unknown, at: string[] = []): Generator<{ at: string; wrong: unknown; apply: (v: unknown) => unknown }> {
  if (value === null || typeof value !== 'object') return;
  for (const [k, v] of Object.entries(value)) {
    const set = (x: unknown) => (Array.isArray(value) ? value.map((o, i) => (String(i) === k ? x : o)) : { ...value, [k]: x });
    for (const wrong of WRONG) yield { at: [...at, k].join('.'), wrong, apply: () => set(wrong) };
    for (const m of mutations(v, [...at, k])) yield { ...m, apply: (x) => set(m.apply(x)) };
  }
}

const NO_BODY = [
  'POST /api/oauth/authorize/requests/:id/deny', 'POST /api/oauth/logout', 'POST /api/pois/:id/enrich', 'POST /api/maps/load',
  'POST /api/admin/cache-cleanup', 'POST /api/admin/maps-unlock', 'POST /api/share/:token/clone', `PUT ${N}/archive`,
  `POST ${N}/audit/:aid/rollback`, `POST ${N}/recompute-travel`,
];

/** 這些端點需要另外的前置資料才會成功；其餘端點的正常內容必須真的寫入成功，否則掃描沒有走到要驗的程式。 */
const BLOCKED_AFTER_VALIDATION: Record<string, number> = {
  'POST /api/account/password': 409, 'PATCH /api/permissions/:id': 403, 'POST /api/invitations/accept': 410, 'POST /api/invitations/revoke': 404,
  'POST /api/oauth/verify': 400, 'POST /api/oauth/reset-password': 400, [`PUT ${N}/health-check`]: 403, 'POST /api/oauth/login': 400,
  'POST /api/oauth/token': 401, 'POST /api/oauth/revoke': 401, 'POST /api/oauth/authorize/requests/:id/intent': 410, 'POST /api/oauth/authorize/requests/:id/approve': 410,
};

async function prepare(route: string) {
  const [method, path] = route.split(' ') as [string, string];
  const f = await fixture();
  const section = Object.keys(notes).findIndex((s) => path.includes(`/notes/${s}`));
  const params: Record<string, string | number> = {
    num: 1, eid: f.eid, poiId: f.poi, sid: f.sid, shareId: f.share, client_id: f.app, section: 'pretrip',
    rowId: f.notes[NOTE_TABLES[section < 0 ? 3 : section]!]!,
    memberId: method === 'PUT' ? crypto.randomUUID() : f.member, expenseId: method === 'PUT' ? crypto.randomUUID() : f.expense, repaymentId: method === 'PUT' ? crypto.randomUUID() : f.repayment,
    id: path.startsWith('/api/pois/') ? f.poi : path.startsWith('/api/poi-favorites') ? f.fav : path.startsWith('/api/trips/') ? f.trip : 1,
  };
  const url = path.replace(/:(\w+)/g, (_, name: string) => String(params[name] ?? name));
  const bearer = await credential(path);
  const send = async (json: unknown) => {
    await db.batch([db.prepare('DELETE FROM rate_limit_buckets'), db.prepare('UPDATE trips SET version = 1 WHERE id = ?').bind(f.trip), db.prepare('UPDATE trip_entry_pois SET version = 1'), db.prepare('UPDATE trip_entries SET version = 1, entry_pois_version = 0'),
      ...VERSIONED.map((t) => db.prepare(`UPDATE ${t} SET version = 1 WHERE trip_id = ?`).bind(f.trip))]);
    return api.request(method, url, { bearer, json });
  };
  return { send, body: bodies(f)[route] };
}

describe('欄位型別不對的請求內容', () => {
  it('每個寫入端點都有測試內容，或列在不收內容的清單', async () => {
    const known = [...Object.keys(bodies(await fixture())), ...NO_BODY];
    expect(routes.filter((r) => !known.includes(r))).toEqual([]);
    expect(known.filter((r) => !routes.includes(r))).toEqual([]);
  });

  it.each(routes.filter((r) => !NO_BODY.includes(r)))('%s 不回 5xx', async (route) => {
    const { send, body } = await prepare(route);
    const base = await send(body);
    const blocked = BLOCKED_AFTER_VALIDATION[route];
    if (blocked) expect(base.status, await base.text()).toBe(blocked);
    else expect(base.ok, `${base.status} ${await base.text()}`).toBe(true);

    const failed: string[] = [];
    for (const m of mutations(body)) {
      const payloads = [m.apply(undefined), ...(m.at.includes('.') ? [] : [{ [m.at]: m.wrong }])];
      for (const json of payloads) {
        const { status } = await send(json);
        if (status >= 500) failed.push(`${m.at}=${JSON.stringify(m.wrong)} → ${status}`);
      }
    }
    expect(failed).toEqual([]);
  }, 60_000);

  it.each([
    ...['email', 'password', 'displayName', 'invitationToken'].map((f) => ['POST /api/oauth/signup', f, [1, {}, []]] as const),
    ['POST /api/oauth/send-verification', 'email', [1, {}, []]],
    ['POST /api/oauth/forgot-password', 'email', [1, {}, []]],
    ['POST /api/oauth/reset-password', 'token', [1, {}, []]],
    ['POST /api/invitations/accept', 'token', [1, {}, []]],
    ['POST /api/invitations/revoke', 'tripId', [1, {}, []]],
    ['POST /api/invitations/revoke', 'email', [1, {}, []]],
    ['POST /api/permissions', 'email', [1, {}, []]],
    ['POST /api/permissions', 'tripId', [1, {}, []]],
    ['POST /api/trips', 'startDate', [1, { toString: 1 }]],
    ['POST /api/poi-favorites/:id/add-to-trip', 'startTime', [1, { toString: 1 }]],
    ['POST /api/dev/apps', 'app_name', [1, {}, []]],
    ['POST /api/dev/apps', 'app_description', [1, {}, []]],
    ['POST /api/admin/maps-lock', 'reason', [1, {}, []]],
    ...Object.entries(notes).flatMap(([section, fields]) => Object.keys(fields).filter((f) => f !== 'ai_source')
      .flatMap((f) => [`POST ${N}/notes/${section}`, `PATCH ${N}/notes/${section}/:rowId`].map((r) => [r, f, [{}, []]] as const))),
    ...['name', 'note', 'lat', 'rating', 'osm_id', 'status'].map((f) => ['PATCH /api/pois/:id', f, [{}, []]] as const),
    ['PATCH /api/pois/:id', 'name', [null]],
    ['PATCH /api/pois/:id', 'status', [null, 'x']],
    [`PATCH ${E}`, 'sort_order', [null, {}]],
    [`PUT ${N}`, 'name', [null, {}]],
    [`POST ${N}/notes/reservations`, 'kind', [1, null]],
    [`POST ${N}/notes/flights`, 'sort_order', [null]],
  ] as ReadonlyArray<readonly [string, string, readonly unknown[]]>)('%s 的 %s 型別不對 → 400 並指出欄位', async (route, field, values) => {
    const { send, body } = await prepare(route);
    for (const value of values) {
      const res = await send({ ...body, [field]: value });
      const { error } = (await res.json()) as { error: { code: string; message: string; detail?: string } };
      expect([res.status, error.code], JSON.stringify(value)).toEqual([400, 'DATA_VALIDATION']);
      expect(`${error.message} ${error.detail ?? ''}`).toContain(field);
    }
  });

  it.each([
    ['PATCH /api/pois/:id', { lat: '1.5', lng: '2.5', rating: '4', phone: 81, note: null }],
    ['POST /api/pois/find-or-create', { name: 'numeric-strings', lat: '1.5', lng: '2.5' }],
    [`PATCH ${N}/notes/reservations/:rowId`, { party_size: '2', sort_order: '3', reservation_no: 123 }],
    [`POST ${N}/notes/flights`, { sort_order: '3', flight_no: 123 }],
    [`PUT ${N}`, { published: '1', description: null }],
    [`POST ${N}/notes/lodgings`, { phone: 81, name: null }],
    [`PATCH ${E}`, { sort_order: '2', description: null }],
  ])('%s 仍接受數字字串、文字欄位的數字與可清空的 null', async (route, patch) => {
    const { send, body } = await prepare(route);
    const res = await send({ ...body, ...patch });
    expect(res.ok, await res.text()).toBe(true);
  });
});
