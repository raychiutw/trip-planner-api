/**
 * Integration test — #138：修改交通段、地點「重新檢查」、寄邀請信的每帳號頻率限制。
 * 超限判定：第 max+1 次請求回 429 SYS_RATE_LIMIT + Retry-After，且不呼叫付費服務。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';

vi.mock('../../src/lib/maps/google-client', () => ({
  computeRoute: vi.fn(async () => ({ polyline: 'mock', distance_meters: 1000, duration_seconds: 600 })),
  getPlaceDetails: vi.fn(async () => ({ lat: 26.2, lng: 127.68, address: 'Naha', business_status: 'OPERATIONAL', rating: 4.2 })),
}));
vi.mock('../../src/lib/maps-lock', () => ({
  assertGoogleAvailable: vi.fn(async () => undefined),
}));

import { createTestDb, disposeMiniflare } from './setup';
import { mockEnv, seedTrip, getDayId, seedEntry, userIdFor } from './helpers';
import { createApi, type Api } from './http';
import { computeRoute, getPlaceDetails } from '../../src/lib/maps/google-client';
import { serviceToken } from './service-token';
import { cleanupTrips } from './cleanup-trips';
import type { Env } from '../../src/env';

const TRIP = 's138-rl-trip';
const OWNER = 's138-rl-owner@test.com';
const SEGMENT_MAX = 60;
const ENRICH_MAX = 20;
const INVITE_MAX = 20;

let db: D1Database;
let api: Api;
let fromEntry: number;
let toEntry: number;
let segId: number;
let enrichPoi: number;

async function seedBucket(key: string, count: number) {
  await db.prepare('INSERT OR REPLACE INTO rate_limit_buckets (bucket_key, count, window_start, locked_until) VALUES (?, ?, ?, NULL)')
    .bind(key, count, Date.now() - 1000).run();
}

async function bucketCount(key: string): Promise<number | undefined> {
  const row = await db.prepare('SELECT count FROM rate_limit_buckets WHERE bucket_key = ?').bind(key).first<{ count: number }>();
  return row?.count;
}

async function monthlyUsed(method: string): Promise<number> {
  const row = await db.prepare('SELECT COALESCE(SUM(count), 0) AS n FROM maps_monthly_usage WHERE method = ?').bind(method).first<{ n: number }>();
  return row?.n ?? 0;
}

async function expectRateLimited(resp: Response) {
  expect(resp.status).toBe(429);
  expect(Number(resp.headers.get('Retry-After'))).toBeGreaterThan(0);
  const body = await resp.json() as { error: { code: string } };
  expect(body.error.code).toBe('SYS_RATE_LIMIT');
}

async function entryWithCoords(dayId: number, sortOrder: number, lat: number, lng: number): Promise<number> {
  const poi = await db.prepare(`INSERT INTO pois (type, name, lat, lng) VALUES ('attraction', ?, ?, ?) RETURNING id`)
    .bind(`s138-rl-poi-${sortOrder}`, lat, lng).first<{ id: number }>();
  return seedEntry(db, dayId, { sortOrder, poiId: poi!.id });
}

beforeAll(async () => {
  db = await createTestDb();
  api = createApi({ env: mockEnv(db, { GOOGLE_MAPS_API_KEY: 'test-key', SESSION_SECRET: 'test-session-secret-32-chars-long' } as Partial<Env>) });
  await seedTrip(db, { id: TRIP, owner: OWNER });
  const day1 = await getDayId(db, TRIP, 1);
  fromEntry = await entryWithCoords(day1, 1, 26.2, 127.68);
  toEntry = await entryWithCoords(day1, 2, 26.21, 127.69);
  const now = Date.now();
  const r = await db.prepare(
    `INSERT INTO trip_segments (trip_id, from_entry_id, to_entry_id, mode, min, distance_m, source, computed_at, updated_at)
     VALUES (?, ?, ?, 'walking', 5, 400, 'google', ?, ?) RETURNING id`,
  ).bind(TRIP, fromEntry, toEntry, now, now).first<{ id: number }>();
  segId = r!.id;
  const poi = await db.prepare(`INSERT INTO pois (type, name, place_id) VALUES ('attraction', 's138-rl-enrich', 'ChIJ_s138') RETURNING id`).first<{ id: number }>();
  enrichPoi = poi!.id;
  await db.prepare('INSERT INTO trip_entry_pois (entry_id, poi_id, sort_order) VALUES (?, ?, 1)')
    .bind(await seedEntry(db, day1, { sortOrder: 3 }), enrichPoi).run();
});

beforeEach(async () => {
  await db.prepare("DELETE FROM rate_limit_buckets WHERE bucket_key LIKE 'segment-travel:%' OR bucket_key LIKE 'poi-enrich:%' OR bucket_key LIKE 'invitation:%'").run();
  vi.mocked(computeRoute).mockClear();
  vi.mocked(getPlaceDetails).mockClear();
});

afterAll(async () => {
  await db.prepare("DELETE FROM rate_limit_buckets WHERE bucket_key LIKE 'segment-travel:%' OR bucket_key LIKE 'poi-enrich:%' OR bucket_key LIKE 'invitation:%'").run();
  await db.prepare('DELETE FROM trip_invitations WHERE trip_id = ?').bind(TRIP).run();
  await db.prepare("DELETE FROM audit_log WHERE table_name = 'pois' AND record_id = ?").bind(enrichPoi).run();
  await db.prepare('DELETE FROM audit_log WHERE trip_id = ?').bind(TRIP).run();
  await cleanupTrips(db, [TRIP], ['s138-rl-%']);
  await disposeMiniflare();
});

describe('修改交通段 — 每帳號限流', () => {
  const segmentBucket = `segment-travel:user:${userIdFor(OWNER)}`;
  const patch = (json: Record<string, unknown>) =>
    api.request('PATCH', `/api/trips/${TRIP}/segments/${segId}`, { as: OWNER, json });
  const post = (json: Record<string, unknown>) =>
    api.request('POST', `/api/trips/${TRIP}/segments`, { as: OWNER, json: { from_entry_id: fromEntry, to_entry_id: toEntry, ...json } });

  it('PATCH 未超過上限 → 200，計入一次，每月總額度也計入一次', async () => {
    await seedBucket(segmentBucket, SEGMENT_MAX - 1);
    const before = await monthlyUsed('ComputeRoutes');
    expect((await patch({ mode: 'driving' })).status).toBe(200);
    expect(await bucketCount(segmentBucket)).toBe(SEGMENT_MAX);
    expect(await monthlyUsed('ComputeRoutes')).toBe(before + 1);
  });

  it('PATCH 超過上限 → 429，且不打 Google Routes、不計入每月總額度', async () => {
    await seedBucket(segmentBucket, SEGMENT_MAX);
    const before = await monthlyUsed('ComputeRoutes');
    await expectRateLimited(await patch({ mode: 'driving' }));
    expect(computeRoute).not.toHaveBeenCalled();
    expect(await monthlyUsed('ComputeRoutes')).toBe(before);
  });

  it('POST 超過上限 → 429，且不打 Google Routes', async () => {
    await seedBucket(segmentBucket, SEGMENT_MAX);
    await expectRateLimited(await post({ mode: 'walking' }));
    expect(computeRoute).not.toHaveBeenCalled();
  });

  it('手填分鐘不會重算交通 → 不受限流影響', async () => {
    await seedBucket(segmentBucket, SEGMENT_MAX);
    expect((await patch({ mode: 'driving', min: 12 })).status).toBe(200);
    expect((await post({ mode: 'transit', submode: 'train', min: 20 })).status).toBe(201);
  });
});

describe('地點「重新檢查」— 每帳號限流', () => {
  const enrichBucket = `poi-enrich:user:${userIdFor(OWNER)}`;
  const enrich = () => api.request('POST', `/api/pois/${enrichPoi}/enrich?tripId=${TRIP}`, { as: OWNER });

  it('未超過上限 → 200，計入一次，每月總額度也計入一次', async () => {
    await seedBucket(enrichBucket, ENRICH_MAX - 1);
    const before = await monthlyUsed('GetPlace');
    expect((await enrich()).status).toBe(200);
    expect(await bucketCount(enrichBucket)).toBe(ENRICH_MAX);
    expect(await monthlyUsed('GetPlace')).toBe(before + 1);
  });

  it('超過上限 → 429，且不打 Place Details、不計入每月總額度', async () => {
    await seedBucket(enrichBucket, ENRICH_MAX);
    const before = await monthlyUsed('GetPlace');
    await expectRateLimited(await enrich());
    expect(getPlaceDetails).not.toHaveBeenCalled();
    expect(await monthlyUsed('GetPlace')).toBe(before);
  });

  it('維運排程（ops:poi service token）不受每帳號限流', async () => {
    const bearer = await serviceToken(db, ['ops:poi'], 's138-poi-cron');
    for (let i = 0; i < ENRICH_MAX + 1; i++) {
      expect((await api.request('POST', `/api/pois/${enrichPoi}/enrich`, { bearer })).status).toBe(200);
    }
  });
});

describe('寄邀請信 — 每帳號限流', () => {
  const inviteBucket = `invitation:user:${userIdFor(OWNER)}`;
  const invite = (email: string) => api.request('POST', '/api/permissions', { as: OWNER, json: { email, tripId: TRIP } });
  const invitationFor = (email: string) =>
    db.prepare('SELECT 1 AS hit FROM trip_invitations WHERE trip_id = ? AND invited_email = ?').bind(TRIP, email).first();

  it('未超過上限 → 201，計入一次', async () => {
    await seedBucket(inviteBucket, INVITE_MAX - 1);
    expect((await invite('s138-rl-invitee-a@test.com')).status).toBe(201);
    expect(await bucketCount(inviteBucket)).toBe(INVITE_MAX);
  });

  it('超過上限 → 429，且不建立邀請、不寄信', async () => {
    await seedBucket(inviteBucket, INVITE_MAX);
    await expectRateLimited(await invite('s138-rl-invitee-b@test.com'));
    expect(await invitationFor('s138-rl-invitee-b@test.com')).toBeNull();
  });
});
