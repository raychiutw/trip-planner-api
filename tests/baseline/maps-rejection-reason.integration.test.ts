import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createTestDb, disposeMiniflare } from './setup';
import { mockEnv } from './helpers';
import { createApi, type Api } from './http';
import { stubGoogle, jsonOk } from './google-stub';
import { computeRoute } from '../../src/lib/maps/google-client';

const API_KEY = 'AIzaTestKey_0123456789abcdefghijklmnopq';
const google = stubGoogle();
let db: D1Database;
let api: Api;

beforeAll(async () => {
  db = await createTestDb();
  api = createApi({ env: mockEnv(db, { GOOGLE_MAPS_API_KEY: API_KEY }) });
});

afterAll(async () => {
  google.restore();
  await db.prepare("DELETE FROM rate_limit_buckets WHERE bucket_key LIKE 'route:ip:203.0.113.%'").run();
  await disposeMiniflare();
});

beforeEach(async () => {
  google.reset();
  await db.prepare("DELETE FROM api_logs WHERE path = '/api/route'").run();
});

async function loggedError(status: number, body: unknown) {
  google.respond(() => jsonOk(body, status));
  const res = await api.get('/api/route?from=127.1,26.1&to=127.2,26.2', { headers: { 'CF-Connecting-IP': '203.0.113.150' } });
  expect(res.status).toBe(502);
  expect(await res.text()).not.toContain('PERMISSION_DENIED');
  const row = await db.prepare("SELECT error FROM api_logs WHERE path = '/api/route'").first<{ error: string }>();
  return row!.error;
}

describe('Google 拒絕原因寫進 api_logs', () => {
  it('保留 status、reason、message', async () => {
    const error = await loggedError(403, {
      error: {
        status: 'PERMISSION_DENIED',
        message: 'Requests from referer <empty> are blocked.',
        details: [{ reason: 'API_KEY_HTTP_REFERRER_BLOCKED' }],
      },
    });
    expect(error).toContain('Routes 403');
    expect(error).toContain('PERMISSION_DENIED');
    expect(error).toContain('API_KEY_HTTP_REFERRER_BLOCKED');
    expect(error).toContain('Requests from referer <empty> are blocked.');
  });

  it('Google 訊息裡帶金鑰 → 遮掉，且整段截到 300 字以內', async () => {
    const error = await loggedError(403, {
      error: {
        status: 'PERMISSION_DENIED',
        message: `Consumer 'api_key:${API_KEY}' has been suspended. other AIzaOther_0123456789abcdefghijklmnopqr ${'x'.repeat(1000)}`,
        details: [{ reason: 'CONSUMER_SUSPENDED' }],
      },
    });
    expect(error).toContain('CONSUMER_SUSPENDED');
    expect(error).not.toContain(API_KEY);
    expect(error).not.toMatch(/AIza[0-9A-Za-z_-]{10}/);
    expect(error.length).toBeLessThanOrEqual('MAPS_UPSTREAM_FAILED: '.length + 300);
  });
});

describe('maps 錯誤分成摘要與細節', () => {
  it('summary 只有 API 名稱與狀態碼，detail 帶 Google 拒絕原因', async () => {
    google.respond(() => jsonOk({ error: { status: 'PERMISSION_DENIED', message: 'blocked' } }, 403));
    await expect(computeRoute(API_KEY, { lat: 26.1, lng: 127.1 }, { lat: 26.2, lng: 127.2 })).rejects.toMatchObject({
      code: 'MAPS_UPSTREAM_FAILED',
      summary: 'Routes 403',
      detail: expect.stringContaining('PERMISSION_DENIED: blocked'),
    });
  });
});
