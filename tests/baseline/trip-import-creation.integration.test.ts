import { beforeAll, afterAll, expect, it, vi } from 'vitest';
import { createTestDb, disposeMiniflare } from './setup';
import { mockEnv, seedUser, userIdFor } from './helpers';
import { createApi } from './http';
import { cleanupImportedTrips } from './cleanup-imported';

// 走 HTTP 邊界（tests/api/http.ts）。故障注入（failStatements）是 env 層級的基礎設施故障，不是檢查 SQL 形狀。
let db: D1Database;
const email = 'trip-creation@test.com';

beforeAll(async () => { db = await createTestDb(); await seedUser(db, email); });
afterAll(async () => {
  await cleanupImportedTrips(db, email, ['大型匯入%', '匯入故障%', '匯入補償%', '匯入受限%', '匯入共用 POI%', '同名匯入%', '匯入住宿轉換%', '匯入型別%', '匯入天數%']);
  await disposeMiniflare();
});

function payload(name: string, count = 60) {
  return {
    schemaVersion: 1,
    meta: { name, title: name, countries: 'JP', destinations: [{ name: '沖繩', dayQuota: 2 }] },
    days: [0, 1].map((day) => ({
      dayNum: day + 1, date: `2026-09-${day + 20}`, dayOfWeek: '日', label: `第 ${day + 1} 天`,
      hotel: { name: `${name}飯店${day}`, type: 'hotel' },
      timeline: Array.from({ length: count / 2 }, (_, i) => ({
        sortOrder: i + 1,
        stopPois: [
          { sortOrder: 1, name: `${name}正選${day}-${i}`, type: 'attraction', note: '正選備註', reservation: '已預訂' },
          { sortOrder: 2, name: `${name}備選${day}-${i}`, type: 'restaurant', note: '備選備註' },
        ],
      })),
    })),
    segments: [{ fromEntryIdx: 0, toEntryIdx: 1, mode: 'walking', min: 5, description: '沿海步道' }, { fromEntryIdx: count / 2, toEntryIdx: count / 2 + 1, mode: 'walking', min: 6 }],
    notes: {
      flights: [{ airline: '航司', flightNo: 'AB123' }],
      lodgings: [{ name: '住宿筆記' }],
      reservations: [{ kind: 'restaurant', title: '晚餐' }],
      pretripNotes: [{ section: 'general', title: '提醒', content: '帶護照' }],
      emergencyContacts: [{ name: '聯絡人', kind: 'personal' }],
    },
  };
}

function failStatements(patterns: RegExp[]): D1Database {
  return new Proxy(db, { get(target, property) {
    if (property === 'prepare') return (sql: string) => {
      const hit = patterns.find((pattern) => pattern.test(sql));
      if (hit) {
        patterns.splice(patterns.indexOf(hit), 1);
        const failure = target.prepare('SELECT json(?)').bind('injected-invalid-json');
        return new Proxy(failure, { get(stmt, member) {
          if (member === 'bind') return () => failure;
          const value = Reflect.get(stmt, member);
          return typeof value === 'function' ? value.bind(stmt) : value;
        } });
      }
      return target.prepare(sql);
    };
    const value = Reflect.get(target, property);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
}

async function importTrip(body: unknown, requestDb = db) {
  return createApi({ env: mockEnv(requestDb) }).request('POST', '/api/trips/import', { as: email, json: body });
}

it('匯入 60 個 entry 後，多日、舊檔住宿、正選備選與 segment 均指向新行程', async () => {
  const response = await importTrip(payload('大型匯入成功'));
  expect(response.status).toBe(201);
  const { tripId } = await response.json() as { tripId: string };
  const counts = await db.prepare(`SELECT
    (SELECT COUNT(*) FROM trip_days WHERE trip_id = ?) AS days,
    (SELECT COUNT(*) FROM trip_entries e JOIN trip_days d ON d.id = e.day_id WHERE d.trip_id = ?) AS entries,
    (SELECT COUNT(*) FROM trip_entry_pois ep JOIN trip_entries e ON e.id = ep.entry_id JOIN trip_days d ON d.id = e.day_id WHERE d.trip_id = ?) AS pois,
    (SELECT COUNT(*) FROM trip_segments WHERE trip_id = ?) AS segments`
  ).bind(tripId, tripId, tripId, tripId).first<{ days: number; entries: number; pois: number; segments: number }>();
  expect(counts).toEqual({ days: 2, entries: 62, pois: 122, segments: 2 });
  const meta = await db.prepare('SELECT owner_user_id, name, title, published, data_source, lang FROM trips WHERE id = ?')
    .bind(tripId).first<Record<string, unknown>>();
  expect(meta).toMatchObject({ owner_user_id: userIdFor(email), name: '大型匯入成功', title: '大型匯入成功', published: 0, data_source: 'imported', lang: 'zh-TW' });
  const owner = await db.prepare('SELECT role FROM trip_permissions WHERE trip_id = ? AND user_id = ?')
    .bind(tripId, userIdFor(email)).first<{ role: string }>();
  expect(owner?.role).toBe('owner');
  const destination = await db.prepare('SELECT name, day_quota FROM trip_destinations WHERE trip_id = ?')
    .bind(tripId).first<{ name: string; day_quota: number }>();
  expect(destination).toEqual({ name: '沖繩', day_quota: 2 });
  const content = await db.prepare(`SELECT ep.sort_order, ep.note, ep.reservation, e.entry_pois_version
    FROM trip_entry_pois ep JOIN trip_entries e ON e.id = ep.entry_id JOIN trip_days d ON d.id = e.day_id
    WHERE d.trip_id = ? AND d.day_num = 1 AND e.sort_order = 1 ORDER BY ep.sort_order`)
    .bind(tripId).all<{ sort_order: number; note: string; reservation: string | null; entry_pois_version: number }>();
  expect(content.results).toEqual([
    { sort_order: 1, note: '正選備註', reservation: '已預訂', entry_pois_version: 1 },
    { sort_order: 2, note: '備選備註', reservation: null, entry_pois_version: 1 },
  ]);
  const notes = await db.prepare('SELECT content FROM trip_pretrip_notes WHERE trip_id = ?').bind(tripId).all<{ content: string }>();
  expect(notes.results).toEqual([{ content: '帶護照' }]);
  for (const table of ['trip_flights', 'trip_lodgings', 'trip_reservations', 'trip_emergency_contacts']) {
    const row = await db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE trip_id = ?`).bind(tripId).first<{ n: number }>();
    expect(row?.n).toBe(1);
  }
  const links = await db.prepare(`SELECT d.day_num AS from_day, d2.day_num AS to_day
    FROM trip_segments s JOIN trip_entries e ON e.id = s.from_entry_id JOIN trip_days d ON d.id = e.day_id
    JOIN trip_entries e2 ON e2.id = s.to_entry_id JOIN trip_days d2 ON d2.id = e2.day_id
    WHERE s.trip_id = ? ORDER BY d.day_num`).bind(tripId).all<{ from_day: number; to_day: number }>();
  expect(links.results).toEqual([{ from_day: 1, to_day: 1 }, { from_day: 2, to_day: 2 }]);
  const described = await db.prepare('SELECT description FROM trip_segments WHERE trip_id = ? ORDER BY id').bind(tripId).all();
  expect(described.results).toEqual([{ description: '沿海步道' }, { description: null }]);
  const audit = await db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE trip_id = ? AND table_name = 'trip_entries' AND action = 'insert'").bind(tripId).first<{ n: number }>();
  expect(audit?.n).toBe(62);
});

it.each([
  ['day', /INSERT INTO trip_days/],
  ['entry', /INSERT INTO trip_entries/],
  ['junction', /INSERT INTO trip_entry_pois/],
  ['segment', /INSERT INTO trip_segments/],
] as const)('%s 必要寫入故障回失敗，且不殘留新行程結構', async (phase, sql) => {
  const body = payload(`匯入故障 ${phase}`, 2);
  const response = await importTrip(body, failStatements([sql]));
  expect(response.status).toBeGreaterThanOrEqual(500);
  const trip = await db.prepare('SELECT id FROM trips WHERE name = ?').bind(body.meta.name).first();
  expect(trip).toBeNull();
  const pois = await db.prepare('SELECT COUNT(*) AS n FROM pois WHERE name LIKE ?').bind(`${body.meta.name}%`).first<{ n: number }>();
  expect(pois?.n).toBe(0);
});

it('超過 50 筆 entry 已提交後 segment 失敗，補償清除本次行程並允許重試', async () => {
  const body = payload('大型匯入後段故障');
  const auditsBefore = await db.prepare('SELECT COUNT(*) AS n FROM audit_log WHERE changed_by = ?').bind(email).first<{ n: number }>();
  const failed = await importTrip(body, failStatements([/INSERT INTO trip_segments/]));
  expect(failed.status).toBeGreaterThanOrEqual(500);
  const left = await db.prepare('SELECT COUNT(*) AS n FROM trips WHERE name = ?').bind(body.meta.name).first<{ n: number }>();
  expect(left?.n).toBe(0);
  const auditsAfter = await db.prepare('SELECT COUNT(*) AS n FROM audit_log WHERE changed_by = ?').bind(email).first<{ n: number }>();
  expect(auditsAfter?.n).toBe(auditsBefore?.n);
  expect((await importTrip(body)).status).toBe(201);
});

it('建立及補償都失敗時，回應能辨識清理未完成', async () => {
  const body = payload('匯入補償故障', 2);
  // 行為變更：新 api 對 5xx 一律不回 detail（只回通用訊息），「清理失敗」改為只進伺服器 log（AppError.detail），
  // 回應只剩 code=SYS_DB_ERROR。舊入口會把 detail 放進回應。
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const response = await importTrip(body, failStatements([/INSERT INTO trip_segments/, /DELETE FROM trips WHERE id/]));
    expect(response.status).toBeGreaterThanOrEqual(500);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'SYS_DB_ERROR' } });
    expect(logged.mock.calls.flat().some((a) => String(a).includes('清理失敗'))).toBe(true);
  } finally {
    logged.mockRestore();
  }
});

it('失敗補償保留原有共用 POI；fill-null 補入的空欄仍保留', async () => {
  const body = payload('匯入共用 POI 補償', 2);
  const name = `${body.meta.name}正選0-0`;
  const original = await db.prepare("INSERT INTO pois (type, name, address, rating) VALUES ('attraction', ?, NULL, 4.5) RETURNING id")
    .bind(name).first<{ id: number }>();
  Object.assign(body.days[0]!.timeline[0]!.stopPois[0]!, { address: '新補地址', rating: 1 });
  expect((await importTrip(body, failStatements([/INSERT INTO trip_segments/]))).status).toBeGreaterThanOrEqual(500);
  const row = await db.prepare('SELECT id, address, rating FROM pois WHERE id = ?').bind(original!.id)
    .first<{ id: number; address: string; rating: number }>();
  expect(row).toEqual({ id: original!.id, address: '新補地址', rating: 4.5 });
});

it('匯入入口拒絕無效資料，重複匯入同名行程仍建立各自的 ID', async () => {
  expect((await importTrip({ schemaVersion: 1, meta: {}, days: [] })).status).toBe(400);
  const body = payload('同名匯入', 2);
  const first = await importTrip(body);
  const second = await importTrip(body);
  expect(first.status).toBe(201);
  expect(second.status).toBe(201);
  const firstId = (await first.json() as { tripId: string }).tripId;
  const secondId = (await second.json() as { tripId: string }).tripId;
  expect(firstId).not.toBe(secondId);
});

it('舊檔的每日住宿：當天已有同一間就略過，沒有就成為最後一個停留點；交通說明照樣匯入', async () => {
  const body = payload('匯入住宿轉換', 2);
  Object.assign(body.days[0]!.timeline[0]!.stopPois[0]!, { name: `${body.meta.name}飯店0`, type: 'hotel' });
  Object.assign(body, { segments: [] });
  const response = await importTrip(body);
  expect(response.status).toBe(201);
  const { tripId } = await response.json() as { tripId: string };
  const rows = await db.prepare(`SELECT d.day_num, p.name, p.type FROM trip_entries e JOIN trip_days d ON d.id = e.day_id
    JOIN trip_entry_pois ep ON ep.entry_id = e.id AND ep.sort_order = 1 JOIN pois p ON p.id = ep.poi_id
    WHERE d.trip_id = ? ORDER BY d.day_num, e.sort_order`).bind(tripId).all();
  expect(rows.results).toEqual([
    { day_num: 1, name: '匯入住宿轉換飯店0', type: 'hotel' },
    { day_num: 2, name: '匯入住宿轉換正選1-0', type: 'attraction' },
    { day_num: 2, name: '匯入住宿轉換飯店1', type: 'hotel' },
  ]);
});

it('舊檔的每日住宿與當天飯店相鄰但 placeId 不同，視為兩間，都保留', async () => {
  const body = payload('匯入住宿轉換相鄰', 2);
  const spot = { type: 'hotel', lat: 26.2, lng: 127.7 };
  Object.assign(body.days[0]!.timeline[0]!.stopPois[0]!, spot, { placeId: 'place-a' });
  Object.assign(body.days[0]!.hotel, spot, { lat: 26.2003, placeId: 'place-b' });
  const response = await importTrip(body);
  expect(response.status).toBe(201);
  const { tripId } = await response.json() as { tripId: string };
  const n = await db.prepare('SELECT COUNT(*) AS n FROM trip_entries e JOIN trip_days d ON d.id = e.day_id WHERE d.trip_id = ? AND d.day_num = 1').bind(tripId).first();
  expect(n).toEqual({ n: 2 });
});

const TEXT_FIELDS = [
  'meta.name', 'meta.title', 'meta.description', 'meta.countries', 'meta.destinationCountries',
  'meta.destinations[0].name', 'meta.destinations[0].subAreas[0]',
  'days[0].date', 'days[0].dayOfWeek', 'days[0].label',
  ...['startTime', 'endTime', 'description', 'note', 'source'].map((f) => `days[0].timeline[0].${f}`),
  ...['name', 'category', 'hours', 'price', 'address', 'placeId', 'place_id', 'reservation', 'reservationUrl', 'description', 'note']
    .map((f) => `days[0].timeline[0].stopPois[0].${f}`),
  'days[0].hotel.name', 'days[0].hotel.address',
  'segments[0].description',
  ...['airline', 'flightNo', 'cabinClass', 'departAirport', 'arriveAirport', 'departAt', 'arriveAt', 'note'].map((f) => `notes.flights[0].${f}`),
  ...['name', 'address', 'checkInAt', 'checkOutAt', 'bookingNo', 'phone', 'note'].map((f) => `notes.lodgings[0].${f}`),
  ...['title', 'reservedAt', 'reservationNo', 'phone', 'note'].map((f) => `notes.reservations[0].${f}`),
  ...['section', 'title', 'content'].map((f) => `notes.pretripNotes[0].${f}`),
  ...['name', 'relationship', 'phone', 'email'].map((f) => `notes.emergencyContacts[0].${f}`),
];

const clearLimits = () => db.prepare("DELETE FROM rate_limit_buckets WHERE bucket_key LIKE 'trip-import:%'").run();

function withValue(path: string, value: unknown) {
  const body = payload('匯入型別', 2);
  Object.assign(body.meta.destinations[0]!, { subAreas: ['那霸'] });
  const keys = path.split(/[.[\]]+/).filter(Boolean);
  const last = keys.pop()!;
  let target = body as unknown as Record<string, unknown>;
  for (const key of keys) target = target[key] as Record<string, unknown>;
  target[last] = value;
  return body;
}

it('文字欄位是物件或陣列時回 400 並指出欄位，不建立行程', async () => {
  for (const path of TEXT_FIELDS) {
    for (const value of [{ toString: 1 }, { a: 1 }, ['x']]) {
      await clearLimits();
      const response = await importTrip(withValue(path, value));
      const { error } = await response.json() as { error: { code: string; detail?: string } };
      expect([path, response.status, error.code]).toEqual([path, 400, 'DATA_VALIDATION']);
      expect(error.detail).toContain(path);
    }
  }
  const left = await db.prepare("SELECT COUNT(*) AS n FROM trips WHERE name LIKE '匯入型別%'").first<{ n: number }>();
  expect(left?.n).toBe(0);
});

it('文字欄位是數字、布林或 null 時照樣匯入', async () => {
  for (const value of [123, true, null]) {
    await clearLimits();
    const response = await importTrip(withValue('days[0].timeline[0].stopPois[0].note', value));
    expect(response.status).toBe(201);
  }
});

it.each([
  ['相同', 1, 1], ['小數截成整數', 1, 1.5], ['第二天沒填', 2, undefined], ['第二天是 0', 2, 0],
])('兩天的 dayNum 重複（%s）時回 400 並指出是哪一天，不建立行程', async (_, first, second) => {
  await clearLimits();
  const body = payload('匯入天數重複', 2);
  Object.assign(body.days[0]!, { dayNum: first });
  Object.assign(body.days[1]!, { dayNum: second });
  const response = await importTrip(body);
  const { error } = await response.json() as { error: { code: string; detail?: string } };
  expect([response.status, error.code]).toEqual([400, 'DATA_VALIDATION']);
  expect(error.detail).toContain('days[1].dayNum');
  expect(await db.prepare("SELECT id FROM trips WHERE name LIKE '匯入天數重複%'").first()).toBeNull();
});

it('dayNum 不照順序、從中間開始或都沒填時照樣匯入', async () => {
  for (const [first, second, expected] of [[2, 1, [1, 2]], [5, 6, [5, 6]], [undefined, undefined, [1, 2]]] as const) {
    await clearLimits();
    const body = payload('匯入天數順序', 2);
    Object.assign(body.days[0]!, { dayNum: first });
    Object.assign(body.days[1]!, { dayNum: second });
    const response = await importTrip(body);
    expect(response.status).toBe(201);
    const { tripId } = await response.json() as { tripId: string };
    const rows = await db.prepare('SELECT day_num FROM trip_days WHERE trip_id = ? ORDER BY day_num').bind(tripId).all<{ day_num: number }>();
    expect(rows.results.map((r) => r.day_num)).toEqual(expected);
  }
});
