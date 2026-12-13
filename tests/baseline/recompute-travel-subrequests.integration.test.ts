import { describe, it, expect, beforeEach, afterAll, afterEach, vi } from 'vitest';

vi.mock('../../src/lib/maps/google-client', () => ({
  computeRoute: vi.fn(async (_key: string, origin: { lat: number }, destination: { lat: number }) => ({
    polyline: 'mock',
    distance_meters: Math.round(destination.lat * 1000),
    duration_seconds: Math.round(origin.lat * 1000) % 7200,
  })),
}));

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createTestDb, disposeMiniflare } from './setup';
import { mockEnv, seedTrip, getDayId, seedEntry, seedPoi, userIdFor } from './helpers';
import { sessionFor } from './account-session-helper';
import { createApi } from './http';
import { traceD1 } from '../support/d1-trace';
import { computeRoute } from '../../src/lib/maps/google-client';
import { billingMonth } from '../../src/lib/maps-quota';
import { mapsQuotaExhausted } from '../../src/lib/maps/quota-error';
import type { Env } from '../../src/env';

const WORKERS_FREE_SUBREQUESTS = 50;

let db: D1Database;

async function seedTripWithPairs(tripId: string, days: number, entriesPerDay: number) {
  await seedTrip(db, { id: tripId, days });
  for (let d = 1; d <= days; d++) {
    const dayId = await getDayId(db, tripId, d);
    for (let i = 1; i <= entriesPerDay; i++) {
      const poi = await seedPoi(db, { name: `${tripId}-${d}-${i}` });
      await db.prepare('UPDATE pois SET lat=?, lng=? WHERE id=?').bind(26 + d * 0.1 + i * 0.02, 127.7, poi).run();
      await seedEntry(db, dayId, { sortOrder: i, poiId: poi });
    }
  }
}

async function recomputeCountingSubrequests(tripId: string, query: string) {
  const traced = traceD1(db, 0);
  const env = mockEnv(traced.db, { GOOGLE_MAPS_API_KEY: 'test-key' } as Partial<Env>);
  const api = createApi({ env });
  const bearer = await createApi({ env: mockEnv(db) }).tokenFor('user@test.com');
  const fetchSpy = vi.spyOn(globalThis, 'fetch');
  vi.mocked(computeRoute).mockClear();
  const res = await api.request('POST', `https://test.com/api/trips/${tripId}/recompute-travel${query}`, { bearer });
  const subrequests = traced.calls.length + vi.mocked(computeRoute).mock.calls.length + fetchSpy.mock.calls.length;
  return { res, subrequests };
}

beforeEach(async () => {
  db = await createTestDb();
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await disposeMiniflare();
});

type RecomputePage = { pairsComputed: number; nextFrom?: string };

async function recomputeAllPages(tripId: string, query: string) {
  const pages: Array<{ status: number; subrequests: number; body: RecomputePage }> = [];
  let next: string | undefined;
  do {
    const sep = query ? '&' : '?';
    const { res, subrequests } = await recomputeCountingSubrequests(tripId, next ? `${query}${sep}from=${next}` : query);
    const body = (await res.json()) as RecomputePage;
    pages.push({ status: res.status, subrequests, body });
    next = body.nextFrom;
  } while (next && pages.length < 20);
  return pages;
}

async function expectEveryPairComputedFromGoogle(tripId: string, expectedPairs: number) {
  const { results } = await db.prepare(
    `SELECT s.min, s.distance_m, s.source, pf.lat AS from_lat, pt.lat AS to_lat
     FROM trip_segments s
     JOIN trip_entry_pois ef ON ef.entry_id = s.from_entry_id AND ef.sort_order = 1
     JOIN pois pf ON pf.id = ef.poi_id
     JOIN trip_entry_pois et ON et.entry_id = s.to_entry_id AND et.sort_order = 1
     JOIN pois pt ON pt.id = et.poi_id
     WHERE s.trip_id = ?`,
  ).bind(tripId).all<{ min: number; distance_m: number; source: string; from_lat: number; to_lat: number }>();
  expect(results).toHaveLength(expectedPairs);
  for (const s of results) {
    expect(s.source).toBe('google');
    expect(s.distance_m).toBe(Math.round(s.to_lat * 1000));
    expect(s.min).toBe(Math.round((Math.round(s.from_lat * 1000) % 7200) / 60));
  }
}

describe('POST /api/trips/:id/recompute-travel — 每次呼叫的子請求', () => {
  it('一般行程（每天 6 段 × 3 天）不超過 Workers Free 每次 50 次', async () => {
    await seedTripWithPairs('trip-sub-small', 3, 7);
    const { res, subrequests } = await recomputeCountingSubrequests('trip-sub-small', '?day=all');
    expect(res.status).toBe(200);
    expect(((await res.json()) as { pairsComputed: number }).pairsComputed).toBe(18);
    expect(subrequests).toBeLessThanOrEqual(WORKERS_FREE_SUBREQUESTS);
  });

  it('大行程（6 天 × 9 段）重算全部天數：分頁續算，每頁不超過 50 次，每段都算到', async () => {
    await seedTripWithPairs('trip-sub-big', 6, 10);
    const pages = await recomputeAllPages('trip-sub-big', '?day=all');
    expect(pages.length).toBeGreaterThan(1);
    for (const p of pages) {
      expect(p.status).toBe(200);
      expect(p.subrequests).toBeLessThanOrEqual(WORKERS_FREE_SUBREQUESTS);
    }
    expect(pages.at(-1)!.body.nextFrom).toBeUndefined();
    expect(pages.reduce((n, p) => n + p.body.pairsComputed, 0)).toBe(54);
    await expectEveryPairComputedFromGoogle('trip-sub-big', 54);
  });

  it('單一天段數超過每頁上限（day=1，44 段）：同一天內分頁續算', async () => {
    await seedTripWithPairs('trip-sub-longday', 1, 45);
    const pages = await recomputeAllPages('trip-sub-longday', '?day=1');
    expect(pages.length).toBeGreaterThan(1);
    for (const p of pages) {
      expect(p.status).toBe(200);
      expect(p.subrequests).toBeLessThanOrEqual(WORKERS_FREE_SUBREQUESTS);
    }
    expect(pages.reduce((n, p) => n + p.body.pairsComputed, 0)).toBe(44);
    await expectEveryPairComputedFromGoogle('trip-sub-longday', 44);
  });

  it('不帶 day 參數（預設整個行程）也分頁續算', async () => {
    await seedTripWithPairs('trip-sub-nodayparam', 6, 10);
    const pages = await recomputeAllPages('trip-sub-nodayparam', '');
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.reduce((n, p) => n + p.body.pairsComputed, 0)).toBe(54);
    await expectEveryPairComputedFromGoogle('trip-sub-nodayparam', 54);
  });

  it('from 格式不合法 → 400', async () => {
    await seedTripWithPairs('trip-sub-badfrom', 1, 3);
    for (const bad of ['abc', '0-1', '2-0', '3', '1-2-3']) {
      const { res } = await recomputeCountingSubrequests('trip-sub-badfrom', `?day=all&from=${bad}`);
      expect(res.status).toBe(400);
    }
  });

  it('每頁只預扣該頁用到的路線額度', async () => {
    await seedTripWithPairs('trip-sub-quota', 6, 10);
    const used = async () => (await db.prepare("SELECT COALESCE(SUM(count), 0) AS n FROM maps_monthly_usage WHERE method = 'ComputeRoutes'").first<{ n: number }>())!.n;
    const { res } = await recomputeCountingSubrequests('trip-sub-quota', '?day=all');
    const first = (await res.json()) as RecomputePage;
    expect(first.nextFrom).toBeDefined();
    expect(await used()).toBe(first.pairsComputed);
    const { res: res2 } = await recomputeCountingSubrequests('trip-sub-quota', `?day=all&from=${first.nextFrom}`);
    const second = (await res2.json()) as RecomputePage;
    expect(await used()).toBe(54);
    expect(first.pairsComputed + second.pairsComputed).toBe(54);
  });

  it('本月剩餘額度不足一頁：只算扣得到的段數，回 nextFrom，子請求不超過 50 次', async () => {
    await seedTripWithPairs('trip-sub-partial', 6, 10);
    await db.prepare('INSERT INTO maps_monthly_usage (month, method, count) VALUES (?, ?, ?)').bind(billingMonth(), 'ComputeRoutes', 9_990).run();
    const { res, subrequests } = await recomputeCountingSubrequests('trip-sub-partial', '?day=all');
    expect(res.status).toBe(200);
    const page = (await res.json()) as RecomputePage;
    expect(page.pairsComputed).toBe(10);
    expect(page.nextFrom).toBe('2-2');
    expect(subrequests).toBeLessThanOrEqual(WORKERS_FREE_SUBREQUESTS);
  });

  it('頁中途 Google 429：回 503 帶 nextFrom，子請求不超過 50 次', async () => {
    await seedTripWithPairs('trip-sub-429', 6, 10);
    vi.mocked(computeRoute).mockImplementationOnce(async () => ({ polyline: 'mock', distance_meters: 1, duration_seconds: 60 }));
    vi.mocked(computeRoute).mockRejectedValueOnce(mapsQuotaExhausted('upstream_rate_limit', new Date(Date.now() + 60_000)));
    const { res, subrequests } = await recomputeCountingSubrequests('trip-sub-429', '?day=all');
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: { nextFrom?: string } }).error.nextFrom).toBe('1-2');
    expect(subrequests).toBeLessThanOrEqual(WORKERS_FREE_SUBREQUESTS);
  });
});

describe('MCP recomputeTravel — 每次工具呼叫的子請求', () => {
  it('大行程：工具回 nextFrom，Bot 帶 from 再呼叫直到算完，每次呼叫不超過 50 次', async () => {
    await seedTripWithPairs('trip-sub-mcp', 6, 10);
    const traced = traceD1(db, 0);
    const api = createApi({ env: mockEnv(traced.db, { GOOGLE_MAPS_API_KEY: 'test-key' } as Partial<Env>) });
    const session = (await sessionFor(db, 'user@test.com', userIdFor('user@test.com'))).bearer;
    const created = await api.request('POST', '/api/account/access-tokens', { bearer: session, json: { name: 'bot', expiresInDays: 30, scopes: ['trips:write'] } });
    expect(created.status).toBe(201);
    const { token } = (await created.json()) as { token: string };
    const client = new Client({ name: 'test-bot', version: '1.0.0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
    await client.connect(new StreamableHTTPClientTransport(new URL('https://test.com/mcp'), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
      fetch: (input, init) => api.fetch(new Request(input, init)),
    }));

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    let from: string | undefined;
    let total = 0;
    let calls = 0;
    do {
      const d1Before = traced.calls.length;
      const routesBefore = vi.mocked(computeRoute).mock.calls.length;
      const fetchBefore = fetchSpy.mock.calls.length;
      const r = await client.callTool({ name: 'recomputeTravel', arguments: { tripId: 'trip-sub-mcp', day: 'all', ...(from ? { from } : {}) } });
      expect(r.isError, JSON.stringify(r.content)).toBeFalsy();
      const subrequests = (traced.calls.length - d1Before) + (vi.mocked(computeRoute).mock.calls.length - routesBefore) + (fetchSpy.mock.calls.length - fetchBefore);
      expect(subrequests).toBeLessThanOrEqual(WORKERS_FREE_SUBREQUESTS);
      const page = r.structuredContent as RecomputePage;
      total += page.pairsComputed;
      from = page.nextFrom;
      calls++;
    } while (from && calls < 20);

    expect(calls).toBeGreaterThan(1);
    expect(total).toBe(54);
    await expectEveryPairComputedFromGoogle('trip-sub-mcp', 54);
    await client.close();
  });
});
