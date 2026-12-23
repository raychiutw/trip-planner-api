/**
 * 公開 MCP「我能改全部資料」的編輯工具（trip-planner#1899）：當日標題、天數、日期、行程資料、公開狀態、
 * 交通段、行程項目 POI。走 HTTP 邊界：存取權杖 → 官方 MCP client → `/mcp`。
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createTestDb, disposeMiniflare } from './setup';
import { getDayId, mockEnv, seedEntry, seedPoi, seedTrip, userIdFor } from './helpers';
import { sessionFor } from './account-session-helper';
import { createApi, type Api } from './http';
import { computeRoute } from '../../src/lib/maps/google-client';

vi.mock('../../src/lib/maps/google-client', async (original) => ({
  ...(await original<typeof import('../../src/lib/maps/google-client')>()),
  computeRoute: vi.fn(async () => ({ polyline: 'mock', distance_meters: 5000, duration_seconds: 600 })),
}));
vi.mock('../../src/lib/maps-lock', async (original) => ({
  ...(await original<typeof import('../../src/lib/maps-lock')>()),
  assertGoogleAvailable: vi.fn(async () => undefined),
}));

const OWNER = 'mcp-fe-owner@test.com';
const TRIP = 'mcp-fe-trip';

let db: D1Database;
let api: Api;
let ownerSession: string;

beforeAll(async () => {
  db = await createTestDb();
  api = createApi({ env: mockEnv(db, { GOOGLE_MAPS_API_KEY: 'test-key' }) });
  await seedTrip(db, { id: TRIP, owner: OWNER, days: 3, published: 0 });
  ownerSession = (await sessionFor(db, OWNER, userIdFor(OWNER))).bearer;
});

beforeEach(async () => {
  await db.prepare('DELETE FROM access_tokens').run();
  await db.prepare("DELETE FROM rate_limit_buckets WHERE bucket_key LIKE 'mcp-%'").run();
});

afterAll(async () => {
  await disposeMiniflare();
});

async function createToken(body: Record<string, unknown>, bearer = ownerSession): Promise<{ token: string; id: string }> {
  const res = await api.request('POST', '/api/account/access-tokens', { bearer, json: { name: 'tool', expiresInDays: 30, ...body } });
  expect(res.status).toBe(201);
  const json = await res.json() as { token: string; accessToken: { id: string } };
  return { token: json.token, id: json.accessToken.id };
}

async function connect(token: string, headers: Record<string, string> = {}): Promise<Client> {
  const client = new Client({ name: 'test-tool', version: '1.0.0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
  const transport = new StreamableHTTPClientTransport(new URL('https://test.com/mcp'), {
    requestInit: { headers: { Authorization: `Bearer ${token}`, ...headers } },
    fetch: (input, init) => api.fetch(new Request(input, init)),
  });
  await client.connect(transport);
  return client;
}

type ToolResult = Awaited<ReturnType<Client['callTool']>>;
const text = (r: ToolResult) => (r.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? '').join('');
const data = <T = Record<string, unknown>>(r: ToolResult) => r.structuredContent as T;


type Args = Record<string, unknown>;
async function withClient(scopes: string[], run: (call: (name: string, args: Args) => Promise<ToolResult>, tokenId: string) => Promise<void>) {
  const { token, id } = await createToken({ scopes });
  const client = await connect(token);
  try {
    await run((name, args) => client.callTool({ name, arguments: args }), id);
  } finally {
    await client.close();
  }
}
function ok(r: ToolResult) {
  expect(r.isError, text(r)).toBeFalsy();
  return data<any>(r);
}
function fails(r: ToolResult, contains?: string) {
  expect(r.isError).toBe(true);
  if (contains) expect(text(r)).toContain(contains);
}
async function twoStops(tripId: string, dayNum = 1) {
  const dayId = await getDayId(db, tripId, dayNum);
  const a = await seedPoi(db, { name: `${tripId}-${dayNum}-A` });
  const b = await seedPoi(db, { name: `${tripId}-${dayNum}-B` });
  await db.prepare('UPDATE pois SET lat = 26.21, lng = 127.68 WHERE id = ?').bind(a).run();
  await db.prepare('UPDATE pois SET lat = 26.22, lng = 127.72 WHERE id = ?').bind(b).run();
  return { a, b, from: await seedEntry(db, dayId, { sortOrder: 1, poiId: a }), to: await seedEntry(db, dayId, { sortOrder: 2, poiId: b }) };
}

describe('存取範圍', () => {
  it('沒有對應範圍就不能呼叫，也不寫入', async () => {
    const write: Array<[string, Args]> = [
      ['patchDay', { dayNum: 1, label: 'x' }], ['addDay', { position: 'end' }], ['shiftTripDates', { startDate: '2031-01-01' }],
      ['updateTrip', { title: 'x' }], ['patchTravel', { entryId: 1, min: 5 }], ['patchEntryPoi', { entryId: 1, poiId: 1, note: 'x' }],
    ];
    const before = await db.prepare('SELECT * FROM trips WHERE id = ?').bind(TRIP).first();
    await withClient(['trips:read'], async (call) => {
      for (const [name, args] of write) fails(await call(name, { tripId: TRIP, ...args }), 'trips:write');
    });
    await withClient(['trips:write'], async (call) => {
      fails(await call('deleteDay', { tripId: TRIP, dayNum: 1 }), 'trips:delete');
      fails(await call('setTripPublished', { tripId: TRIP, published: true }), 'trips:manage');
      fails(await call('updateTrip', { tripId: TRIP, published: 1 }));
    });
    expect(await db.prepare('SELECT * FROM trips WHERE id = ?').bind(TRIP).first()).toEqual(before);
  });

  it('存取權杖只能走 MCP，直接打 REST 一律 401', async () => {
    const { a } = await twoStops(TRIP, 3);
    const { token } = await createToken({ scopes: ['trips:write'] });
    const res = await Promise.all([
      api.request('PUT', `/api/trips/${TRIP}`, { bearer: token, json: { published: 1 } }),
      api.request('DELETE', `/api/trips/${TRIP}/days/2`, { bearer: token }),
      api.request('PATCH', `/api/pois/${a}`, { bearer: token, json: { tripId: TRIP, name: '改名' } }),
    ]);
    for (const r of res) expect(r.status).toBe(401);
    expect(await db.prepare('SELECT published FROM trips WHERE id = ?').bind(TRIP).first()).toEqual({ published: 0 });
    expect(await db.prepare('SELECT name FROM pois WHERE id = ?').bind(a).first()).toEqual({ name: `${TRIP}-3-A` });
  });
});

describe('天', () => {
  it('patchDay 改標題、留下稽核；版本不符或帶其他欄位被拒', async () => {
    await withClient(['trips:write'], async (call, tokenId) => {
      const { version } = ok(await call('getDay', { tripId: TRIP, dayNum: 1 }));
      ok(await call('patchDay', { tripId: TRIP, dayNum: 1, label: '抵達那霸', expectedVersion: version }));
      expect(ok(await call('getDay', { tripId: TRIP, dayNum: 1 }))).toMatchObject({ label: '抵達那霸', version: version + 1 });
      fails(await call('patchDay', { tripId: TRIP, dayNum: 1, label: '舊版本', expectedVersion: version }), 'STALE_ENTRY');
      fails(await call('patchDay', { tripId: TRIP, dayNum: 1, label: '帶日期', date: '2030-01-01' }));
      const audit = await db.prepare("SELECT changed_by FROM audit_log WHERE trip_id = ? AND table_name = 'trip_days' ORDER BY id DESC LIMIT 1").bind(TRIP).first();
      expect(audit).toEqual({ changed_by: `pat:${tokenId}` });
    });
  });

  it('addDay、shiftTripDates、deleteDay 共用行程版本，舊版本一律 STALE_ENTRY', async () => {
    const id = 'mcp-fe-days';
    await seedTrip(db, { id, owner: OWNER, days: 2, published: 0 });
    await twoStops(id, 1);
    await withClient(['trips:write', 'trips:delete'], async (call) => {
      const { version } = ok(await call('getTrip', { tripId: id }));
      ok(await call('addDay', { tripId: id, position: 'end', expectedVersion: version }));
      fails(await call('addDay', { tripId: id, position: 'end', expectedVersion: version }), 'STALE_ENTRY');
      fails(await call('shiftTripDates', { tripId: id, startDate: '2031-05-01', expectedVersion: version }), 'STALE_ENTRY');
      fails(await call('deleteDay', { tripId: id, dayNum: 1, expectedVersion: version }), 'STALE_ENTRY');
      expect(ok(await call('listDays', { tripId: id })).items).toHaveLength(3);

      ok(await call('shiftTripDates', { tripId: id, startDate: '2031-05-01', expectedVersion: version + 1 }));
      expect(ok(await call('listDays', { tripId: id })).items.map((d: any) => d.date)).toEqual(['2031-05-01', '2031-05-02', '2031-05-03']);
      fails(await call('shiftTripDates', { tripId: id, startDate: '2031-02-31' }));

      ok(await call('deleteDay', { tripId: id, dayNum: 1, expectedVersion: version + 2 }));
      expect(ok(await call('listDays', { tripId: id })).items.map((d: any) => [d.dayNum, d.date])).toEqual([[1, '2031-05-02'], [2, '2031-05-03']]);
    });
  });
});

describe('天的編號變動後，舊版本不會對上別天', () => {
  it('前面加一天或刪一天後，用原本讀到的 dayNum 與 version 改標題 → STALE_ENTRY', async () => {
    const id = 'mcp-fe-renumber';
    await seedTrip(db, { id, owner: OWNER, days: 3, published: 0 });
    await withClient(['trips:write', 'trips:delete'], async (call) => {
      const labels = async () => ok(await call('listDays', { tripId: id })).items.map((d: any) => d.label ?? '');
      const patch = (version: number) => call('patchDay', { tripId: id, dayNum: 2, label: '錯天', expectedVersion: version });
      const versionOf = async () => ok(await call('getDay', { tripId: id, dayNum: 2 })).version;
      const before = await labels();
      let version = await versionOf();
      ok(await call('addDay', { tripId: id, position: 'start' }));
      fails(await patch(version), 'STALE_ENTRY');
      version = await versionOf();
      ok(await call('deleteDay', { tripId: id, dayNum: 1 }));
      fails(await patch(version), 'STALE_ENTRY');
      expect(await labels()).toEqual(before);
    });
  });

  it('寫入失敗時行程版本不增加；日期沒變的平移也檢查版本', async () => {
    const id = 'mcp-fe-atomic';
    await seedTrip(db, { id, owner: OWNER, days: 2, published: 0 });
    await withClient(['trips:write'], async (call) => {
      const trip = ok(await call('getTrip', { tripId: id }));
      const [first] = ok(await call('listDays', { tripId: id })).items;
      fails(await call('shiftTripDates', { tripId: id, startDate: first.date, expectedVersion: trip.version + 7 }), 'STALE_ENTRY');
      const failing = new Proxy(db, { get(target, key) {
        if (key === 'prepare') return (sql: string) => target.prepare(/INSERT INTO trip_days/.test(sql) ? sql.replace('trip_days (', 'no_such_table (') : sql);
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      } });
      const res = await createApi({ env: mockEnv(failing) }).request('POST', `/api/trips/${id}/days`, { as: OWNER, json: { position: 'end' } });
      expect(res.status).toBe(500);
      expect(ok(await call('getTrip', { tripId: id })).version).toBe(trip.version);
    });
  });

  it('刪除一天的稽核保留當天的項目、POI 備註與交通段', async () => {
    const id = 'mcp-fe-delete-audit';
    await seedTrip(db, { id, owner: OWNER, days: 2, published: 0 });
    const { a, from } = await twoStops(id);
    await withClient(['trips:write', 'trips:delete'], async (call) => {
      ok(await call('patchEntryPoi', { tripId: id, entryId: from, poiId: a, note: '靠窗' }));
      ok(await call('patchTravel', { tripId: id, entryId: from, type: 'transit', min: 20, desc: '10:05 特急' }));
      ok(await call('deleteDay', { tripId: id, dayNum: 1 }));
    });
    const row = await db.prepare("SELECT snapshot FROM audit_log WHERE trip_id = ? AND table_name = 'trip_days' AND action = 'delete'").bind(id).first<{ snapshot: string }>();
    const snapshot = JSON.parse(row!.snapshot);
    expect(snapshot.entries).toHaveLength(2);
    expect(snapshot.entryPois).toEqual(expect.arrayContaining([expect.objectContaining({ entry_id: from, note: '靠窗' })]));
    expect(snapshot.segments).toEqual([expect.objectContaining({ description: '10:05 特急', min: 20 })]);
  });
});

describe('行程', () => {
  it('updateTrip 改資料與目的地，版本不符被拒', async () => {
    await withClient(['trips:write'], async (call) => {
      const { version } = ok(await call('getTrip', { tripId: TRIP }));
      ok(await call('updateTrip', { tripId: TRIP, title: '沖繩五日', countries: 'JP', destinations: [{ name: '那霸', country: 'JP' }], expectedVersion: version }));
      const trip = ok(await call('getTrip', { tripId: TRIP }));
      expect(trip).toMatchObject({ title: '沖繩五日', countries: 'JP', version: version + 1 });
      expect(trip.destinations).toEqual([expect.objectContaining({ name: '那霸' })]);
      fails(await call('updateTrip', { tripId: TRIP, title: '舊版本', expectedVersion: version }), 'STALE_ENTRY');
    });
  });

  it('setTripPublished 需要 trips:manage，可公開再收回', async () => {
    await withClient(['trips:manage'], async (call) => {
      for (const published of [true, false]) {
        ok(await call('setTripPublished', { tripId: TRIP, published }));
        expect(await db.prepare('SELECT published FROM trips WHERE id = ?').bind(TRIP).first()).toEqual({ published: Number(published) });
      }
    });
  });
});

describe('patchTravel', () => {
  it('建立、改分鐘、只改說明、恢復自動、同一地點；重算保留手動分鐘與說明', async () => {
    const id = 'mcp-fe-travel';
    await seedTrip(db, { id, owner: OWNER, days: 1, published: 0 });
    const { from, to } = await twoStops(id);
    const row = () => db.prepare('SELECT mode, submode, min, source, description, version FROM trip_segments WHERE from_entry_id = ? AND to_entry_id = ?').bind(from, to).first<Record<string, unknown>>();
    await withClient(['trips:write'], async (call) => {
      const patch = (args: Args) => call('patchTravel', { tripId: id, entryId: from, ...args });
      fails(await patch({ desc: '還沒有交通方式' }));
      ok(await patch({ type: 'transit', submode: 'train', min: 42, desc: '10:05 特急' }));
      expect(await row()).toMatchObject({ mode: 'transit', submode: 'train', min: 42, source: 'manual', description: '10:05 特急' });

      const { travel } = ok(await call('getDay', { tripId: id, dayNum: 1 })).timeline[0];
      expect(travel).toMatchObject({ type: 'transit', submode: 'train', min: 42, desc: '10:05 特急', toEntryId: to });
      ok(await patch({ desc: '11:05 特急', expectedVersion: travel.version }));
      expect(await row()).toMatchObject({ submode: 'train', min: 42, source: 'manual', description: '11:05 特急' });
      fails(await patch({ min: 5, expectedVersion: travel.version }), 'STALE_ENTRY');

      ok(await patch({ submode: 'bus' }));
      expect(await row()).toMatchObject({ submode: 'bus', min: 42, description: '11:05 特急' });

      ok(await patch({ type: 'car', min: 33 }));
      ok(await call('recomputeTravel', { tripId: id, day: 'all' }));
      expect(await row()).toMatchObject({ mode: 'driving', min: 33, source: 'manual', description: '11:05 特急' });

      ok(await patch({ auto: true }));
      expect(await row()).toMatchObject({ mode: 'driving', min: 10, source: 'google', description: '11:05 特急' });

      ok(await patch({ samePlace: true, desc: null }));
      expect(await row()).toMatchObject({ description: null });
      expect(ok(await call('getDay', { tripId: id, dayNum: 1 })).timeline[0].travel).toMatchObject({ sameplace: true, desc: null });
    });
  });

  it('等待路線計算時有人先改了分鐘 → 舊版本被拒，不覆蓋', async () => {
    const id = 'mcp-fe-travel-race';
    await seedTrip(db, { id, owner: OWNER, days: 1, published: 0 });
    const { from } = await twoStops(id);
    await withClient(['trips:write'], async (call) => {
      ok(await call('patchTravel', { tripId: id, entryId: from, type: 'car', min: 20 }));
      const { version } = ok(await call('getDay', { tripId: id, dayNum: 1 })).timeline[0].travel;
      vi.mocked(computeRoute).mockImplementationOnce(async () => {
        ok(await call('patchTravel', { tripId: id, entryId: from, min: 99, expectedVersion: version }));
        return { polyline: 'mock', distance_meters: 5000, duration_seconds: 600 };
      });
      fails(await call('patchTravel', { tripId: id, entryId: from, auto: true, expectedVersion: version }), 'STALE_ENTRY');
      expect(ok(await call('getDay', { tripId: id, dayNum: 1 })).timeline[0].travel).toMatchObject({ min: 99, source: 'manual' });
    });
  });

  it('同一個項目留有多段時，讀到的是通往下一站的那段；不再相鄰的段不帶說明', async () => {
    const id = 'mcp-fe-travel-order';
    await seedTrip(db, { id, owner: OWNER, days: 1, published: 0 });
    const { from, to } = await twoStops(id);
    const third = await seedEntry(db, await getDayId(db, id, 1), { sortOrder: 3 });
    const order = (ids: number[]) => db.batch(ids.map((e, i) => db.prepare('UPDATE trip_entries SET sort_order = ? WHERE id = ?').bind(i + 1, e)));
    await withClient(['trips:write'], async (call) => {
      const travel = async () => ok(await call('getDay', { tripId: id, dayNum: 1 })).timeline[0].travel;
      ok(await call('patchTravel', { tripId: id, entryId: from, type: 'transit', min: 20, desc: '10:05 特急' }));
      await order([from, third, to]);
      expect(await travel()).toMatchObject({ toEntryId: to, desc: null });
      ok(await call('patchTravel', { tripId: id, entryId: from, type: 'walk', min: 5 }));
      expect(await travel()).toMatchObject({ toEntryId: third, min: 5 });
      await order([from, to, third]);
      expect(await travel()).toMatchObject({ toEntryId: to, desc: '10:05 特急' });
      ok(await call('patchTravel', { tripId: id, entryId: from, desc: '11:05 特急' }));
      expect(await travel()).toMatchObject({ toEntryId: to, min: 20, desc: '11:05 特急' });
    });
  });

  it('互斥參數、空白修改、過長說明、最後一個項目都被拒', async () => {
    const id = 'mcp-fe-travel-bad';
    await seedTrip(db, { id, owner: OWNER, days: 1, published: 0 });
    const { from, to } = await twoStops(id);
    await withClient(['trips:write'], async (call) => {
      for (const args of [{ min: 5, auto: true }, { samePlace: true, min: 5 }, {}, { type: 'car', desc: '長'.repeat(201) }, { type: 'car', distanceM: 1 }]) {
        fails(await call('patchTravel', { tripId: id, entryId: from, ...args }));
      }
      fails(await call('patchTravel', { tripId: id, entryId: to, type: 'car' }), '最後一個');
      fails(await call('patchTravel', { tripId: id, entryId: from, type: 'car', expectedVersion: 0 }), 'STALE_ENTRY');
    });
    expect(await db.prepare('SELECT COUNT(*) AS n FROM trip_segments WHERE trip_id = ?').bind(id).first()).toEqual({ n: 0 });
  });
});

describe('patchEntryPoi', () => {
  it('只改這個行程的備註與訂位，不動共用 POI', async () => {
    const id = 'mcp-fe-epoi';
    await seedTrip(db, { id, owner: OWNER, days: 1, published: 0 });
    const { a, from } = await twoStops(id);
    const master = () => db.prepare('SELECT * FROM pois WHERE id = ?').bind(a).first();
    const before = await master();
    await withClient(['trips:write'], async (call) => {
      const patch = (args: Args) => call('patchEntryPoi', { tripId: id, entryId: from, poiId: a, ...args });
      ok(await patch({ note: '靠窗', reservation: '18:00 兩位', reservationUrl: 'https://example.com/r', expectedVersion: 0 }));
      expect(ok(await call('getDay', { tripId: id, dayNum: 1 })).timeline[0].master)
        .toMatchObject({ note: '靠窗', reservation: '18:00 兩位', reservationUrl: 'https://example.com/r', version: 1 });
      fails(await patch({ note: '舊版本', expectedVersion: 0 }), 'STALE_ENTRY');
      fails(await patch({ reservationUrl: 'javascript:alert(1)' }));
      fails(await patch({ name: '自訂名稱' }));
      ok(await patch({ reservationUrl: null }));
      expect(ok(await call('getDay', { tripId: id, dayNum: 1 })).timeline[0].master).toMatchObject({ note: '靠窗', reservationUrl: null });
    });
    expect(await master()).toEqual(before);
  });
});

describe('健檢報告', () => {
  it('讀到的 actionTarget 可以原樣寫回', async () => {
    const { from } = await twoStops(TRIP, 2);
    const finding = { severity: 'high', dimension: 'hotel', title: '沒有住宿', description: 'Day 2 沒有飯店' };
    await withClient(['trips:write'], async (call) => {
      ok(await call('saveHealthReport', { tripId: TRIP, findings: [{ ...finding, action_target: { day: 2, entry_id: from } }] }));
      const read = await (await api.get(`/api/trips/${TRIP}/health-check`, { as: OWNER })).json() as any;
      const target = (read.report ?? read).findings[0].actionTarget;
      expect(target).toEqual({ day: 2, entryId: from });
      ok(await call('saveHealthReport', { tripId: TRIP, findings: [{ ...finding, actionTarget: target }] }));
      const again = await (await api.get(`/api/trips/${TRIP}/health-check`, { as: OWNER })).json() as any;
      expect((again.report ?? again).findings[0].actionTarget).toEqual(target);
    });
  });
});
