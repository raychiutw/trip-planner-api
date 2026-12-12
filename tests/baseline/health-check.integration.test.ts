/**
 * Integration test — GET /api/trips/:id/health-check
 * 走 HTTP 邊界（tests/api/http.ts）：user 用真實 bearer token；結果讀真實資料列。
 * 共用 D1：專用 trip id／email（s16-hc-），結束時清掉自己的資料。
 * 寫入（PUT，Bot 的 saveHealthReport）見 mcp-health-report.integration.test.ts。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createTestDb, disposeMiniflare } from './setup';
import { mockEnv, seedTrip, seedUser } from './helpers';
import { createApi, type Api } from './http';
import { cleanupTrips } from './cleanup-trips';

const OWNER = 's16-hc-owner@test.com';
const VISITOR = 's16-hc-visitor@test.com';
const TRIP_LIKE = 's16-hc-%';

let db: D1Database;
let api: Api;

const getHealth = (tripId: string, as = OWNER) =>
  api.get(`/api/trips/${tripId}/health-check`, { as });

const seed = (id: string, days = 3) => seedTrip(db, { id, days, owner: OWNER });

beforeAll(async () => {
  db = await createTestDb();
  api = createApi({ env: mockEnv(db) });
  await seedUser(db, VISITOR);
  const { ownerUserId } = await seed('s16-hc-trip-health');
  await db.prepare(
    `INSERT INTO trip_health_reports (trip_id, user_id, status, request_id, findings_json, created_at, completed_at)
     VALUES ('s16-hc-trip-health', ?, 'completed', NULL, '[]', datetime('now'), datetime('now'))`,
  ).bind(ownerUserId).run();
});

afterAll(async () => {
  const tripIds = (await db.prepare('SELECT id FROM trips WHERE id LIKE ?').bind(TRIP_LIKE).all<{ id: string }>()).results.map((r) => r.id);
  for (const id of tripIds) {
    for (const table of ['trip_health_reports', 'audit_log']) {
      await db.prepare(`DELETE FROM ${table} WHERE trip_id = ?`).bind(id).run();
    }
  }
  await cleanupTrips(db, [TRIP_LIKE]);
  await disposeMiniflare();
});

describe('GET /api/trips/:id/health-check', () => {
  it('取最新 report', async () => {
    const resp = await getHealth('s16-hc-trip-health');
    expect(resp.status).toBe(200);
    const data = await resp.json() as { report: { status: string } | null };
    expect(data.report).toBeTruthy();
    expect(['pending', 'completed', 'failed']).toContain(data.report!.status);
  });

  it('沒做過健檢 → report: null', async () => {
    await seed('s16-hc-trip-no-health');
    const resp = await getHealth('s16-hc-trip-no-health');
    expect(resp.status).toBe(200);
    const data = await resp.json() as { report: unknown };
    expect(data.report).toBeNull();
  });

  // mutation 驗證補的缺口：權限
  it('無該行程權限 → 403；未認證 → 401', async () => {
    expect((await getHealth('s16-hc-trip-health', VISITOR)).status).toBe(403);
    expect((await api.get('/api/trips/s16-hc-trip-health/health-check')).status).toBe(401);
  });
});
