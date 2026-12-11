/**
 * 內建 AI 退場（ADR-0015、api#128）：請求流程、健檢觸發、筆記生成、兩道 AI 閘門與 mint-restricted 的端點全部移除。
 * 走 HTTP 邊界：已登入的行程擁有者呼叫一律 404（DATA_NOT_FOUND），OpenAPI 文件也不再列出；讀取健檢報告與筆記照常。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createTestDb, disposeMiniflare } from './setup';
import { mockEnv, seedTrip } from './helpers';
import { createApi, type Api } from './http';
import { cleanupTrips } from './cleanup-trips';

const TRIP = 'retired-ai-trip';
const OWNER = 'retired-ai-owner@test.com';
const ORIGIN = 'https://trip-planner-dby.pages.dev';

let db: D1Database;
let api: Api;
let requestId: number;

beforeAll(async () => {
  db = await createTestDb();
  api = createApi({ env: mockEnv(db, { ALLOWED_ORIGINS: ORIGIN }) });
  await seedTrip(db, { id: TRIP, owner: OWNER });
  const row = await db.prepare("INSERT INTO trip_requests (trip_id, message, submitted_by, status) VALUES (?, '舊請求', ?, 'open') RETURNING id")
    .bind(TRIP, OWNER).first<{ id: number }>();
  requestId = row!.id;
});

afterAll(async () => {
  await db.prepare('DELETE FROM trip_requests WHERE trip_id = ?').bind(TRIP).run();
  await cleanupTrips(db, [TRIP]);
  await disposeMiniflare();
});

const RETIRED: Array<[method: string, path: string, doc: string, json?: unknown]> = [
  ['GET', '/api/requests?tripId=retired-ai-trip', '/api/requests'],
  ['POST', '/api/requests', '/api/requests', { tripId: TRIP, message: '幫我排第二天' }],
  ['GET', '/api/requests/{req}', '/api/requests/{id}'],
  ['PATCH', '/api/requests/{req}', '/api/requests/{id}', { status: 'failed', terminalReason: 'cancelled' }],
  ['POST', '/api/requests/{req}/sse-ticket', '/api/requests/{id}/sse-ticket'],
  ['GET', '/api/requests/{req}/events', '/api/requests/{id}/events'],
  ['POST', '/api/trips/retired-ai-trip/health-check', '/api/trips/{id}/health-check'],
  ['POST', '/api/trips/retired-ai-trip/notes/tips/generate', '/api/trips/{id}/notes/{type}/generate'],
  ['GET', '/api/trips/retired-ai-trip/notes/ai-state', '/api/trips/{id}/notes/ai-state'],
  ['GET', '/api/account/ai-authorization', '/api/account/ai-authorization'],
  ['POST', '/api/account/ai-authorization', '/api/account/ai-authorization'],
  ['GET', '/api/trips/retired-ai-trip/ai-authorization', '/api/trips/{id}/ai-authorization'],
  ['GET', '/api/account/ai-data-consent', '/api/account/ai-data-consent'],
  ['POST', '/api/account/ai-data-consent', '/api/account/ai-data-consent', { version: 'ai-data-v1' }],
  ['DELETE', '/api/account/ai-data-consent', '/api/account/ai-data-consent'],
  ['POST', '/api/oauth/mint-restricted', '/api/oauth/mint-restricted', { request_id: 1 }],
];

describe('已退場的端點', () => {
  it.each(RETIRED)('%s %s → 404', async (method, path, _doc, json) => {
    const res = await api.request(method, path.replace('{req}', String(requestId)), { as: OWNER, json, headers: { Origin: ORIGIN } });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('DATA_NOT_FOUND');
  });

  it('OpenAPI 文件不再列出', async () => {
    const spec = (await (await api.get('/openapi.json')).json()) as { paths: Record<string, Record<string, unknown>> };
    for (const [method, , doc] of RETIRED) {
      expect(spec.paths[doc]?.[method.toLowerCase()], `${method} ${doc}`).toBeUndefined();
    }
  });
});

describe('讀取既有的健檢報告與筆記照常', () => {
  it('GET /api/trips/:id/health-check 回最新報告', async () => {
    await db.prepare(
      `INSERT INTO trip_health_reports (trip_id, user_id, status, request_id, findings_json, created_at, completed_at)
       SELECT ?, owner_user_id, 'completed', ?, '[]', datetime('now'), datetime('now') FROM trips WHERE id = ?`,
    ).bind(TRIP, requestId, TRIP).run();
    const res = await api.get(`/api/trips/${TRIP}/health-check`, { as: OWNER });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { report: { status: string; findings: unknown[] } };
    expect(body.report.status).toBe('completed');
    expect(body.report.findings).toEqual([]);
  });

  it('GET /api/trips/:id/notes 回各區塊', async () => {
    const res = await api.get(`/api/trips/${TRIP}/notes`, { as: OWNER });
    expect(res.status).toBe(200);
  });
});
