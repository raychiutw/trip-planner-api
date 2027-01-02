/**
 * GET /api/health 對真的 SQLite（套完 migrations）跑一次：證明 `SELECT 1 AS ok` 在真資料庫上判定為健康。
 * 回應形狀、degraded 與 D1 故障的案例在 tests/health.test.ts（用假的 DB，同名案例不在這裡重複）。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createTestDb, disposeMiniflare } from './setup';
import { mockEnv } from './helpers';
import { createApi } from './http';
import { keyMaterial } from '../signing-key-fixture';
import { stubGoogle, jsonOk } from './google-stub';

const google = stubGoogle();
google.respond(() => jsonOk({ id: 'x' }));
afterAll(() => google.restore());

describe('GET /api/health — 回應形狀', () => {
  let db: D1Database;

  beforeAll(async () => {
    db = await createTestDb();
  }, 30000);

  afterAll(disposeMiniflare);

  it('全 ok → healthy + 200', async () => {
    const env = mockEnv(db, { GOOGLE_MAPS_API_KEY: 'x'.repeat(20), OAUTH_SIGNING_PRIVATE_KEY: (await keyMaterial()).pem });
    const resp = await createApi({ env }).get('/api/health');
    const body = (await resp.json()) as Record<string, unknown>;
    expect(resp.status).toBe(200);
    expect(body.status).toBe('healthy');
    expect(body.checks).toEqual({ d1: 'ok', googleMapsKey: 'ok', oauthSigningKey: 'ok' });
  });
});
