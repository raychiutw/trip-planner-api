import { describe, it, expect, beforeEach, afterAll, afterEach, vi } from 'vitest';

vi.mock('../../src/lib/maps/google-client', () => ({
  computeRoute: vi.fn(async () => ({ polyline: 'mock', distance_meters: 2000, duration_seconds: 300 })),
}));

import { createTestDb, disposeMiniflare } from './setup';
import { mockEnv, seedTrip, getDayId, seedEntry, seedPoi } from './helpers';
import { createApi } from './http';
import { traceD1 } from '../support/d1-trace';
import { computeRoute } from '../../src/lib/maps/google-client';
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

describe('POST /api/trips/:id/recompute-travel — 每次呼叫的子請求', () => {
  it('一般行程（每天 6 段 × 3 天）不超過 Workers Free 每次 50 次', async () => {
    await seedTripWithPairs('trip-sub-small', 3, 7);
    const { res, subrequests } = await recomputeCountingSubrequests('trip-sub-small', '?day=all');
    expect(res.status).toBe(200);
    expect(((await res.json()) as { pairsComputed: number }).pairsComputed).toBe(18);
    expect(subrequests).toBeLessThanOrEqual(WORKERS_FREE_SUBREQUESTS);
  });
});
