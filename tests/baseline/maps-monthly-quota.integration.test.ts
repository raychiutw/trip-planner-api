/**
 * Google Maps 每月總額度（api#142）：各計費方法本月用量達上限後不再呼叫 Google，回 503 MAPS_QUOTA_EXHAUSTED。
 * 走 HTTP 邊界；Google 以 google-stub 攔截，時間以假時鐘控制（計費月份依太平洋時間）。
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { createTestDb, disposeMiniflare } from './setup';
import { mockEnv, seedTrip, getDayId, seedEntry, seedPoi } from './helpers';
import { createApi, type Api } from './http';
import { stubGoogle, jsonOk, type GoogleCall } from './google-stub';
import { serviceToken } from './service-token';
import { invalidateLockCache } from '../../src/lib/maps-lock';

let db: D1Database;
let api: Api;
const google = stubGoogle();
const user = 'maps-quota@example.test';
let ipSeq = 0;
const nextIp = () => `10.142.0.${++ipSeq}`;

const seedUsage = (month: string, method: string, count: number) =>
  db.prepare('INSERT OR REPLACE INTO maps_monthly_usage (month, method, count) VALUES (?, ?, ?)').bind(month, method, count).run();

const search = (q: string) =>
  api.get(`/api/poi-search?q=${encodeURIComponent(q)}`, { as: user, headers: { 'CF-Connecting-IP': nextIp() } });

const resolve = (placeId: string) =>
  api.get(`/api/places/resolve?placeId=${encodeURIComponent(placeId)}`, { as: user });
const autocomplete = (q: string) =>
  api.request('POST', '/api/places/autocomplete', { as: user, json: { q, sessionToken: 'sess-142' } });
const route = () =>
  api.get('/api/route?from=127.68,26.21&to=127.75,26.31', { headers: { 'CF-Connecting-IP': nextIp() } });
const mapLoad = (ip = nextIp()) => api.request('POST', '/api/maps/load', { headers: { 'CF-Connecting-IP': ip } });

async function usage() {
  const res = await api.get('/api/admin/maps-usage', { bearer: await serviceToken(db, ['ops:maps']) });
  expect(res.status).toBe(200);
  return (await res.json()) as { month: string; resumeAt: string; methods: Array<{ method: string; used: number; limit: number }> };
}
const usedOf = async (method: string) => (await usage()).methods.find((m) => m.method === method)?.used;

function googleResponder(call: GoogleCall): Response {
  if (call.url.includes('places:searchText')) return jsonOk({ places: [] });
  if (call.url.includes('places:autocomplete')) return jsonOk({ suggestions: [] });
  if (call.url.includes('/v1/places/')) {
    return jsonOk({ id: 'ChIJ_142', displayName: { text: '首里城' }, formattedAddress: '沖繩', location: { latitude: 26.21, longitude: 127.71 } });
  }
  if (call.url.includes('computeRoutes')) {
    return jsonOk({ routes: [{ polyline: { encodedPolyline: '_p~iF~ps|U_ulLnnqC' }, distanceMeters: 1500, duration: '300s' }] });
  }
  throw new Error(`沒有為此請求準備回應：${call.url}`);
}

async function expectQuotaExhausted(res: Response) {
  expect(res.status).toBe(503);
  const body = (await res.json()) as QuotaError;
  expect(body.error.code).toBe('MAPS_QUOTA_EXHAUSTED');
  expect(body.error.message).toBe('本月查詢額度已用完');
  expect(body.error.reason).toBe('monthly_limit');
  return body;
}

type QuotaError = { error: { code: string; message: string; reason: string; resumeAt: string; resumeDate: string } };

beforeAll(async () => {
  db = await createTestDb();
  api = createApi({ env: mockEnv(db, { GOOGLE_MAPS_API_KEY: 'test-key' }) });
});

afterAll(async () => {
  google.restore();
  await disposeMiniflare();
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-15T04:00:00Z'));
  google.reset();
  google.respond(googleResponder);
  await db.prepare('DELETE FROM maps_monthly_usage').run();
  await db.prepare('DELETE FROM pois_search_cache').run();
  await db.prepare('DELETE FROM rate_limit_buckets').run();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('搜尋地點（SearchText）', () => {
  it('本月用量達上限：不呼叫 Google，回 503 MAPS_QUOTA_EXHAUSTED 與恢復日期', async () => {
    await seedUsage('2026-12', 'SearchText', 5000);
    const res = await search('quota-full');
    expect(res.status).toBe(503);
    const body = (await res.json()) as QuotaError;
    expect(body.error.code).toBe('MAPS_QUOTA_EXHAUSTED');
    expect(body.error.message).toBe('本月查詢額度已用完');
    expect(body.error.reason).toBe('monthly_limit');
    expect(body.error.resumeDate).toBe('2027-01-01');
    expect(body.error.resumeAt).toBe('2027-01-01T08:00:00.000Z');
    expect(google.calls).toHaveLength(0);
  });

  it('未達上限：照常呼叫 Google，本月用量加一', async () => {
    await seedUsage('2026-12', 'SearchText', 4998);
    expect((await search('quota-ok')).status).toBe(200);
    expect(google.calls).toHaveLength(1);
    expect(await usedOf('SearchText')).toBe(4999);
  });

  it('命中快取不計入', async () => {
    vi.useRealTimers();
    expect((await search('quota-cache')).status).toBe(200);
    expect((await search('quota-cache')).status).toBe(200);
    expect(google.calls).toHaveLength(1);
    expect(await usedOf('SearchText')).toBe(1);
  });
});

describe('計費月份（太平洋時間）', () => {
  it('台灣已是 1 月 1 日但太平洋時間仍在 12 月：仍擋；太平洋時間月初自動恢復', async () => {
    await seedUsage('2026-12', 'SearchText', 5000);
    vi.setSystemTime(new Date('2027-01-01T07:59:59Z'));
    await expectQuotaExhausted(await search('month-edge-1'));
    expect(google.calls).toHaveLength(0);

    vi.setSystemTime(new Date('2027-01-01T08:00:00Z'));
    expect((await search('month-edge-2')).status).toBe(200);
    expect(google.calls).toHaveLength(1);
    const u = await usage();
    expect(u.month).toBe('2027-01');
    expect(u.methods.find((m) => m.method === 'SearchText')?.used).toBe(1);
  });

  it('夏令時間的月份：恢復時間為太平洋時間午夜（UTC 07:00）', async () => {
    vi.setSystemTime(new Date('2026-07-20T00:00:00Z'));
    await seedUsage('2026-07', 'Autocomplete', 10_000);
    const body = await expectQuotaExhausted(await autocomplete('tokyo'));
    expect(body.error.resumeAt).toBe('2026-08-01T07:00:00.000Z');
    expect(body.error.resumeDate).toBe('2026-08-01');
  });
});

describe('各方法分開計數', () => {
  it('SearchText 用完不影響其他方法', async () => {
    await seedUsage('2026-12', 'SearchText', 5000);
    await expectQuotaExhausted(await search('sep-1'));
    expect((await autocomplete('tokyo')).status).toBe(200);
    expect((await resolve('ChIJ_142')).status).toBe(200);
    expect((await route()).status).toBe(200);
    expect(google.calls).toHaveLength(3);
    const u = await usage();
    expect(u.methods).toEqual([
      { method: 'SearchText', used: 5000, limit: 5000 },
      { method: 'GetPlace', used: 1, limit: 1000 },
      { method: 'GetPlaceName', used: 0, limit: 5000 },
      { method: 'Autocomplete', used: 1, limit: 10_000 },
      { method: 'ComputeRoutes', used: 1, limit: 10_000 },
      { method: 'MapLoad', used: 0, limit: 10_000 },
    ]);
  });

  it('地點建議、地點詳情、路線各自到達上限時回 503 且不呼叫 Google', async () => {
    await seedUsage('2026-12', 'Autocomplete', 10_000);
    await seedUsage('2026-12', 'GetPlace', 1000);
    await seedUsage('2026-12', 'ComputeRoutes', 10_000);
    await expectQuotaExhausted(await autocomplete('tokyo'));
    await expectQuotaExhausted(await resolve('ChIJ_142'));
    await expectQuotaExhausted(await route());
    expect(google.calls).toHaveLength(0);
  });
});

describe('地點詳情只查名稱（mode=name）', () => {
  const nameOnly = (qs = '') => api.get(`/api/places/resolve?placeId=ChIJ_142&mode=name${qs}`, { as: user });

  it('計入獨立的 GetPlaceName（上限 5,000），不計入 GetPlace', async () => {
    expect((await nameOnly()).status).toBe(200);
    const u = await usage();
    expect(u.methods.find((m) => m.method === 'GetPlaceName')).toEqual({ method: 'GetPlaceName', used: 1, limit: 5000 });
    expect(u.methods.find((m) => m.method === 'GetPlace')?.used).toBe(0);
  });

  it('GetPlace 用完時名稱模式照常可用；完整模式仍回 503', async () => {
    await seedUsage('2026-12', 'GetPlace', 1000);
    expect((await nameOnly()).status).toBe(200);
    await expectQuotaExhausted(await resolve('ChIJ_142'));
    expect(google.calls).toHaveLength(1);
  });

  it('GetPlaceName 用完回 503 且不呼叫 Google；完整模式不受影響', async () => {
    await seedUsage('2026-12', 'GetPlaceName', 4999);
    expect((await nameOnly()).status).toBe(200);
    expect(await usedOf('GetPlaceName')).toBe(5000);
    await expectQuotaExhausted(await nameOnly());
    expect(google.calls).toHaveLength(1);
    expect((await resolve('ChIJ_142')).status).toBe(200);
    expect(await usedOf('GetPlace')).toBe(1);
  });

  it('帶 sessionToken 時 Google 依 Enterprise 計費，計入 GetPlace', async () => {
    expect((await nameOnly('&sessionToken=sess-name')).status).toBe(200);
    expect(await usedOf('GetPlace')).toBe(1);
    expect(await usedOf('GetPlaceName')).toBe(0);
  });
});

describe('Google 呼叫失敗（未計費）', () => {
  it('5xx、429、網路錯誤都退回已扣的次數', async () => {
    google.respond(() => new Response('{}', { status: 500 }));
    expect((await search('refund-5xx')).status).toBe(502);
    google.respond(() => new Response(JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED' } }), { status: 429 }));
    expect((await resolve('ChIJ_142')).status).toBe(503);
    google.respond(() => { throw new TypeError('network down'); });
    expect((await route()).status).toBe(502);
    expect(google.calls).toHaveLength(3);
    expect(await usedOf('SearchText')).toBe(0);
    expect(await usedOf('GetPlace')).toBe(0);
    expect(await usedOf('ComputeRoutes')).toBe(0);
  });

  it('退回後額度可再使用：剩 1 次時失敗一次，下一次仍可呼叫', async () => {
    await seedUsage('2026-12', 'Autocomplete', 9_999);
    google.respond(() => new Response('{}', { status: 503 }));
    expect((await autocomplete('refund-retry')).status).toBe(502);
    google.respond(googleResponder);
    expect((await autocomplete('refund-retry')).status).toBe(200);
    expect(await usedOf('Autocomplete')).toBe(10_000);
  });
});

describe('並行請求', () => {
  it('剩 3 次額度時同時送 10 個請求，只有 3 個呼叫 Google', async () => {
    await seedUsage('2026-12', 'SearchText', 4997);
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => search(`parallel-${i}`)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(3);
    expect(results.filter((r) => r.status === 503)).toHaveLength(7);
    expect(google.calls).toHaveLength(3);
    expect(await usedOf('SearchText')).toBe(5000);
  });
});

describe('重新檢查與重算交通也計入', () => {
  it('POST /api/pois/:id/enrich（排程與「重新檢查」）計入 GetPlace，用完回 503', async () => {
    const ops = await serviceToken(db, ['ops:poi']);
    const poiId = await seedPoi(db, { name: 'quota-142-enrich' });
    await db.prepare('UPDATE pois SET place_id = ? WHERE id = ?').bind('ChIJ_142', poiId).run();
    await seedUsage('2026-12', 'GetPlace', 999);
    expect((await api.request('POST', `/api/pois/${poiId}/enrich`, { bearer: ops })).status).toBe(200);
    expect(await usedOf('GetPlace')).toBe(1000);
    await expectQuotaExhausted(await api.request('POST', `/api/pois/${poiId}/enrich`, { bearer: ops }));
    expect(google.calls).toHaveLength(1);
  });

  it('重算整趟交通：每段計入 ComputeRoutes；剩餘額度不足一頁時只算扣得到的段數並以 nextFrom 續算，剩 0 才回 503', async () => {
    const tripId = 'quota-142-trip';
    const { ownerUserId } = await seedTrip(db, { id: tripId, owner: user });
    expect(ownerUserId).toBeTruthy();
    const day1 = await getDayId(db, tripId, 1);
    const coords: Array<[number, number]> = [[26.3175, 127.7539], [26.3175, 127.7589], [26.196, 127.6458]];
    for (const [i, [lat, lng]] of coords.entries()) {
      const poiId = await seedPoi(db, { name: `quota-142-r${i}` });
      await db.prepare('UPDATE pois SET lat = ?, lng = ? WHERE id = ?').bind(lat, lng, poiId).run();
      await seedEntry(db, day1, { sortOrder: i + 1, poiId });
    }
    const recompute = () => api.request('POST', `/api/trips/${tripId}/recompute-travel?day=all`, { as: user });

    await seedUsage('2026-12', 'ComputeRoutes', 10_000);
    await expectQuotaExhausted(await recompute());
    expect(google.calls).toHaveLength(0);
    expect(await usedOf('ComputeRoutes')).toBe(10_000);

    await seedUsage('2026-12', 'ComputeRoutes', 9_999);
    const partial = await recompute();
    expect(partial.status).toBe(200);
    const page = (await partial.json()) as { pairsComputed: number; nextFrom?: string };
    expect(page.pairsComputed).toBe(1);
    expect(page.nextFrom).toBe('1-2');
    expect(google.calls).toHaveLength(1);
    expect(await usedOf('ComputeRoutes')).toBe(10_000);

    await seedUsage('2026-12', 'ComputeRoutes', 9_998);
    const full = await recompute();
    expect(full.status).toBe(200);
    expect(((await full.json()) as { nextFrom?: string }).nextFrom).toBeUndefined();
    expect(google.calls).toHaveLength(3);
    expect(await usedOf('ComputeRoutes')).toBe(10_000);
  });
});

describe('交通段編輯（PATCH／POST segments）', () => {
  async function seedPair(tripId: string) {
    await seedTrip(db, { id: tripId, owner: user });
    const day1 = await getDayId(db, tripId, 1);
    const entries: number[] = [];
    for (const [i, [lat, lng]] of ([[26.4937, 127.9202], [26.5687, 127.8826]] as const).entries()) {
      const poiId = await seedPoi(db, { name: `${tripId}-p${i}` });
      await db.prepare('UPDATE pois SET lat = ?, lng = ? WHERE id = ?').bind(lat, lng, poiId).run();
      entries.push(await seedEntry(db, day1, { sortOrder: i + 1, poiId }));
    }
    const now = Date.now();
    const seg = await db.prepare(
      `INSERT INTO trip_segments (trip_id, from_entry_id, to_entry_id, mode, min, distance_m, source, computed_at, updated_at)
       VALUES (?, ?, ?, 'driving', 18, 9300, 'google', ?, ?) RETURNING id`,
    ).bind(tripId, entries[0], entries[1], now, now).first<{ id: number }>();
    return { from: entries[0]!, to: entries[1]!, sid: seg!.id };
  }
  const patchSeg = (tripId: string, sid: number) =>
    api.request('PATCH', `/api/trips/${tripId}/segments/${sid}`, { as: user, json: { mode: 'walking' } });
  const postSeg = (tripId: string, from: number, to: number) =>
    api.request('POST', `/api/trips/${tripId}/segments`, { as: user, json: { from_entry_id: from, to_entry_id: to, mode: 'walking' } });
  const segRow = (sid: number) =>
    db.prepare('SELECT mode, "min", source FROM trip_segments WHERE id = ?').bind(sid).first<{ mode: string; min: number; source: string | null }>();

  it('每月額度用完：PATCH 與 POST 回 503 MAPS_QUOTA_EXHAUSTED，不呼叫 Google、不改交通段', async () => {
    const { from, to, sid } = await seedPair('quota-seg-full');
    await seedUsage('2026-12', 'ComputeRoutes', 10_000);
    await expectQuotaExhausted(await patchSeg('quota-seg-full', sid));
    await expectQuotaExhausted(await postSeg('quota-seg-full', from, to));
    expect(google.calls).toHaveLength(0);
    expect(await segRow(sid)).toEqual({ mode: 'driving', min: 18, source: 'google' });
  });

  it('手動停用開關啟用：PATCH 回 503 MAPS_LOCKED', async () => {
    const { sid } = await seedPair('quota-seg-locked');
    await db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('google_maps_locked', 'true')").run();
    invalidateLockCache();
    try {
      const res = await patchSeg('quota-seg-locked', sid);
      expect(res.status).toBe(503);
      expect(((await res.json()) as QuotaError).error.code).toBe('MAPS_LOCKED');
      expect(google.calls).toHaveLength(0);
    } finally {
      await db.prepare("DELETE FROM app_settings WHERE key = 'google_maps_locked'").run();
      invalidateLockCache();
    }
  });

  it('Google 其他失敗（5xx）：維持保留舊值，PATCH 回 200', async () => {
    const { sid } = await seedPair('quota-seg-5xx');
    google.respond(() => new Response('{}', { status: 500 }));
    const res = await patchSeg('quota-seg-5xx', sid);
    expect(res.status).toBe(200);
    expect(await segRow(sid)).toEqual({ mode: 'walking', min: 18, source: null });
    expect(await usedOf('ComputeRoutes')).toBe(0);
  });
});

describe('重算整趟交通遇到額度錯誤', () => {
  it('Google 回額度錯誤時中止，不逐段繼續呼叫，回 503 MAPS_QUOTA_EXHAUSTED（upstream_rate_limit）', async () => {
    const tripId = 'quota-142-trip-abort';
    await seedTrip(db, { id: tripId, owner: user });
    const day1 = await getDayId(db, tripId, 1);
    const coords: Array<[number, number]> = [[26.3175, 127.7539], [26.196, 127.6458], [26.21, 127.68], [26.33, 127.80]];
    for (const [i, [lat, lng]] of coords.entries()) {
      const poiId = await seedPoi(db, { name: `quota-142-abort-${i}` });
      await db.prepare('UPDATE pois SET lat = ?, lng = ? WHERE id = ?').bind(lat, lng, poiId).run();
      await seedEntry(db, day1, { sortOrder: i + 1, poiId });
    }
    google.respond(() => new Response(JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED' } }), { status: 429 }));
    const res = await api.request('POST', `/api/trips/${tripId}/recompute-travel?day=all`, { as: user });
    expect(res.status).toBe(503);
    const body = (await res.json()) as QuotaError;
    expect(body.error.code).toBe('MAPS_QUOTA_EXHAUSTED');
    expect(body.error.reason).toBe('upstream_rate_limit');
    expect((body.error as { nextFrom?: string }).nextFrom).toBe('1-1');
    expect(google.calls).toHaveLength(1);
    expect(await usedOf('ComputeRoutes')).toBe(0);
  });

  it('頁中途遇到 Google 429：已算好的段寫入、未用的額度退回，回 503 並帶 nextFrom 從遇錯的那段續算', async () => {
    const tripId = 'quota-142-trip-midpage';
    await seedTrip(db, { id: tripId, owner: user });
    const day1 = await getDayId(db, tripId, 1);
    const coords: Array<[number, number]> = [[26.3175, 127.7539], [26.196, 127.6458], [26.21, 127.68], [26.33, 127.80]];
    for (const [i, [lat, lng]] of coords.entries()) {
      const poiId = await seedPoi(db, { name: `quota-142-midpage-${i}` });
      await db.prepare('UPDATE pois SET lat = ?, lng = ? WHERE id = ?').bind(lat, lng, poiId).run();
      await seedEntry(db, day1, { sortOrder: i + 1, poiId });
    }
    google.respond(() => google.calls.length === 1
      ? googleResponder(google.calls[0]!)
      : new Response(JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED' } }), { status: 429 }));
    const res = await api.request('POST', `/api/trips/${tripId}/recompute-travel?day=all`, { as: user });
    expect(res.status).toBe(503);
    const body = (await res.json()) as QuotaError & { error: { nextFrom?: string } };
    expect(body.error.reason).toBe('upstream_rate_limit');
    expect(body.error.nextFrom).toBe('1-2');
    expect(google.calls).toHaveLength(2);
    expect(await usedOf('ComputeRoutes')).toBe(1);
    const segs = await db.prepare('SELECT source, distance_m FROM trip_segments WHERE trip_id = ?').bind(tripId).all<{ source: string; distance_m: number }>();
    expect(segs.results).toEqual([{ source: 'google', distance_m: 1500 }]);

    google.respond(googleResponder);
    const resumed = await api.request('POST', `/api/trips/${tripId}/recompute-travel?day=all&from=${body.error.nextFrom}`, { as: user });
    expect(resumed.status).toBe(200);
    expect(((await resumed.json()) as { pairsComputed: number }).pairsComputed).toBe(2);
    expect(await usedOf('ComputeRoutes')).toBe(3);
  });
});

describe('POST /api/maps/load（網頁地圖載入登記）', () => {
  it('不需登入；額度內回 200 { allowed: true } 並計入 MapLoad', async () => {
    const res = await mapLoad();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ allowed: true });
    expect(await usedOf('MapLoad')).toBe(1);
    expect(google.calls).toHaveLength(0);
  });

  it('達上限回 503 MAPS_QUOTA_EXHAUSTED 與恢復日期；下個計費月份恢復', async () => {
    await seedUsage('2026-12', 'MapLoad', 10_000);
    const body = await expectQuotaExhausted(await mapLoad());
    expect(body.error.resumeDate).toBe('2027-01-01');
    expect(body.error.resumeAt).toBe('2027-01-01T08:00:00.000Z');
    vi.setSystemTime(new Date('2027-01-01T08:00:00Z'));
    expect((await mapLoad()).status).toBe(200);
  });

  it('手動停用開關啟用時回 503 MAPS_LOCKED，不計入 MapLoad', async () => {
    await db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('google_maps_locked', 'true')").run();
    invalidateLockCache();
    try {
      const res = await mapLoad();
      expect(res.status).toBe(503);
      const body = (await res.json()) as QuotaError;
      expect(body.error.code).toBe('MAPS_LOCKED');
      expect(body.error.message).toBe('地圖查詢暫停中，請稍後再試');
      expect(await usedOf('MapLoad')).toBe(0);
    } finally {
      await db.prepare("DELETE FROM app_settings WHERE key = 'google_maps_locked'").run();
      invalidateLockCache();
    }
  });

  it('同一 IP 登記過於頻繁回 429，不再計入', async () => {
    const ip = '10.142.9.9';
    for (let i = 0; i < 300; i++) expect((await mapLoad(ip)).status).toBe(200);
    const res = await mapLoad(ip);
    expect(res.status).toBe(429);
    expect(await usedOf('MapLoad')).toBe(300);
  });
});
