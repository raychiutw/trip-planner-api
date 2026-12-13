/**
 * GET /api/poi-search 需登入、每人每日上限、不向 Google 要評分（api#141）。
 * 走 HTTP 邊界；Google 以 google-stub 攔截，斷言送出的欄位組合。
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createTestDb, disposeMiniflare } from './setup';
import { mockEnv, userIdFor } from './helpers';
import { createApi, type Api } from './http';
import { stubGoogle, jsonOk } from './google-stub';
import { serviceToken } from './service-token';
import { setCachedSearch } from '../../src/lib/maps/cache';
import type { PlacesSearchTextResult } from '../../src/lib/maps/google-client';

let db: D1Database;
let api: Api;
const google = stubGoogle();
const user = 'poi-search-141@example.test';
const otherUser = 'poi-search-141-b@example.test';

const place = {
  id: 'ChIJ_141',
  displayName: { text: '美麗海水族館' },
  formattedAddress: '沖繩縣本部町',
  location: { latitude: 26.69, longitude: 127.87 },
  primaryType: 'aquarium',
  rating: 4.6,
};

const search = (q: string, opts: { as?: string; bearer?: string; ip?: string } = {}) =>
  api.get(`/api/poi-search?q=${encodeURIComponent(q)}`, { ...opts, headers: { 'CF-Connecting-IP': opts.ip ?? '10.141.0.1' } });

const lockBucket = (key: string) =>
  db.prepare('INSERT OR REPLACE INTO rate_limit_buckets (bucket_key, count, window_start, locked_until) VALUES (?, ?, ?, ?)')
    .bind(key, 200, Date.now(), Date.now() + 3600_000).run();

beforeAll(async () => {
  db = await createTestDb();
  api = createApi({ env: mockEnv(db, { GOOGLE_MAPS_API_KEY: 'test-key' }) });
});

afterAll(async () => {
  google.restore();
  await disposeMiniflare();
});

beforeEach(async () => {
  google.reset();
  google.respond(() => jsonOk({ places: [place] }));
  await db.prepare('DELETE FROM pois_search_cache').run();
  await db.prepare('DELETE FROM rate_limit_buckets').run();
  await db.prepare('DELETE FROM maps_monthly_usage').run();
});

describe('需登入', () => {
  it('未登入回 401 AUTH_REQUIRED，不呼叫 Google', async () => {
    const res = await search('美麗海');
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('AUTH_REQUIRED');
    expect(google.calls).toHaveLength(0);
  });

  it('登入使用者可以搜尋', async () => {
    expect((await search('美麗海', { as: user })).status).toBe(200);
    expect(google.calls).toHaveLength(1);
  });

  it('沒有使用者身分的服務憑證也可以搜尋（排程與代理程式）', async () => {
    const token = await serviceToken(db, ['ops:poi'], 'poi-search-141-cron');
    expect((await search('美麗海', { bearer: token })).status).toBe(200);
  });
});

describe('每人每日上限', () => {
  it('到達上限回 429 RATE_LIMITED 與 Retry-After，不呼叫 Google', async () => {
    await lockBucket(`poi-search:user-${userIdFor(user)}`);
    const res = await search('美麗海', { as: user });
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBeTruthy();
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('RATE_LIMITED');
    expect(google.calls).toHaveLength(0);
  });

  it('上限以使用者計，不以 IP 計：同一 IP 的其他使用者不受影響', async () => {
    await lockBucket(`poi-search:user-${userIdFor(user)}`);
    expect((await search('美麗海', { as: user, ip: '10.141.9.9' })).status).toBe(429);
    expect((await search('美麗海', { as: otherUser, ip: '10.141.9.9' })).status).toBe(200);
  });

  it('同一使用者每日 200 次，第 201 次回 429', async () => {
    for (let i = 0; i < 200; i++) expect((await search(`daily-${i}`, { as: user, ip: `10.141.1.${i % 250}` })).status).toBe(200);
    expect((await search('daily-201', { as: user })).status).toBe(429);
  });

  it('命中快取不計入：已達上限時快取命中照常回應', async () => {
    await setCachedSearch(db, '快取命中', undefined, []);
    await lockBucket(`poi-search:user-${userIdFor(user)}`);
    const res = await search('快取命中', { as: user });
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Cache')).toBe('HIT');
  });

  it('命中快取不計入：用掉 199 次後連續命中快取，第 200 次仍可呼叫 Google', async () => {
    await setCachedSearch(db, '快取命中', undefined, []);
    await db.prepare('INSERT INTO rate_limit_buckets (bucket_key, count, window_start, locked_until) VALUES (?, ?, ?, NULL)')
      .bind(`poi-search:user-${userIdFor(user)}`, 199, Date.now()).run();
    for (let i = 0; i < 3; i++) expect((await search('快取命中', { as: user })).status).toBe(200);
    expect((await search('第兩百次', { as: user })).status).toBe(200);
    expect((await search('第兩百零一次', { as: user })).status).toBe(429);
    expect(google.calls).toHaveLength(1);
  });
});

describe('不向 Google 要評分', () => {
  it('送出的欄位組合不含評分', async () => {
    await search('美麗海', { as: user });
    const mask = google.calls[0]!.headers.get('X-Goog-FieldMask')!.split(',');
    expect(mask).not.toContain('places.rating');
    expect(mask).toEqual(expect.arrayContaining(['places.id', 'places.displayName', 'places.formattedAddress', 'places.location']));
  });

  it('回應保留評分欄位但為空值（含命中快取）', async () => {
    const miss = (await (await search('美麗海', { as: user })).json()) as { results: Array<Record<string, unknown>> };
    expect(miss.results[0]).toHaveProperty('rating', null);
    const hit = await search('美麗海', { as: user });
    expect(hit.headers.get('X-Cache')).toBe('HIT');
    const body = (await hit.json()) as { results: Array<Record<string, unknown>> };
    expect(body.results[0]).toHaveProperty('rating', null);
  });

  it('舊快取裡留有評分時，回應仍為空值', async () => {
    await setCachedSearch(db, '舊快取', undefined, [{ place_id: 'ChIJ_old', name: '舊', address: '', lat: 1, lng: 2, category: '', rating: 4.2 } as PlacesSearchTextResult]);
    const res = await search('舊快取', { as: user });
    expect(res.headers.get('X-Cache')).toBe('HIT');
    const body = (await res.json()) as { results: Array<Record<string, unknown>> };
    expect(body.results[0]).toHaveProperty('rating', null);
  });
});
