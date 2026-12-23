import { describe, it, expect, afterEach, vi } from 'vitest';
import { app } from '../src/app';
import type { Env } from '../src/env';
import { stubGoogle, jsonOk } from './baseline/google-stub';
import { keyMaterial } from './signing-key-fixture';

const statement = { bind: () => statement, first: async () => ({ ok: 1 }) };
const db = { prepare: () => statement } as unknown as D1Database;
const { pem } = await keyMaterial();
const google = stubGoogle();

let keys = 0;
const freshKey = () => `health-test-key-${++keys}`;

async function health(apiKey: string, DB: D1Database = db) {
  const env = { DB, GOOGLE_MAPS_API_KEY: apiKey, OAUTH_SIGNING_PRIVATE_KEY: pem } as Env;
  const resp = await app.request('/api/health', {}, env);
  const body = (await resp.json()) as { status: string; checks: { googleMapsKey: string } };
  return { code: resp.status, status: body.status, key: body.checks.googleMapsKey };
}

const invalidKey = () => jsonOk({ error: { status: 'INVALID_ARGUMENT', details: [{ reason: 'API_KEY_INVALID' }] } }, 400);
const blocked = () => jsonOk({ error: { status: 'PERMISSION_DENIED', details: [{ reason: 'API_KEY_SERVICE_BLOCKED' }] } }, 403);
const badRequest = () => jsonOk({ error: { status: 'INVALID_ARGUMENT' } }, 400);
const accepted = (url: string) => (url.includes('routes.') ? badRequest() : jsonOk({ id: 'x' }));

afterEach(() => {
  google.reset();
  vi.useRealTimers();
});

describe('GET /api/health — Google Maps 金鑰被拒', () => {
  it('金鑰無效 → rejected、degraded、200', async () => {
    google.respond(invalidKey);
    expect(await health(freshKey())).toEqual({ code: 200, status: 'degraded', key: 'rejected' });
  });
});

describe('GET /api/health — 探測範圍', () => {
  it('只有 Routes 被拒（金鑰漏勾 API）→ rejected', async () => {
    google.respond(({ url }) => (url.includes('routes.') ? blocked() : jsonOk({ id: 'x' })));
    expect((await health(freshKey())).key).toBe('rejected');
  });

  it('只用不計費的請求：Places 只要 id，Routes 送空 body', async () => {
    google.respond(({ url }) => accepted(url));
    const apiKey = freshKey();
    expect(await health(apiKey)).toEqual({ code: 200, status: 'healthy', key: 'ok' });
    const [places, routes] = [...google.calls].sort((a, b) => a.url.localeCompare(b.url));
    expect(google.calls).toHaveLength(2);
    expect(places!.method).toBe('GET');
    expect(places!.headers.get('X-Goog-FieldMask')).toBe('id');
    expect(routes!.url).toBe('https://routes.googleapis.com/directions/v2:computeRoutes');
    expect(routes!.body).toEqual({});
    for (const call of google.calls) {
      expect(call.headers.get('X-Goog-Api-Key')).toBe(apiKey);
      expect(call.url).not.toContain(apiKey);
    }
  });
});

describe('GET /api/health — 快取', () => {
  it('5 分鐘內不重打，過期後重新探測並恢復', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const apiKey = freshKey();
    google.respond(invalidKey);
    await health(apiKey);
    google.respond(({ url }) => accepted(url));
    vi.advanceTimersByTime(299_000);
    expect((await health(apiKey)).key).toBe('rejected');
    expect(google.calls).toHaveLength(2);
    vi.advanceTimersByTime(2_000);
    expect((await health(apiKey)).key).toBe('ok');
    expect(google.calls).toHaveLength(4);
  });

  it('換了金鑰立刻重新探測', async () => {
    google.respond(invalidKey);
    await health(freshKey());
    google.respond(({ url }) => accepted(url));
    expect((await health(freshKey())).key).toBe('ok');
  });
});

describe('GET /api/health — 探測沒有結論', () => {
  it.each([
    ['額度 429', () => jsonOk({ error: { status: 'RESOURCE_EXHAUSTED' } }, 429)],
    ['配額 403', () => jsonOk({ error: { status: 'PERMISSION_DENIED', details: [{ reason: 'RATE_LIMIT_EXCEEDED' }] } }, 403)],
    ['Google 500', () => jsonOk({}, 500)],
    ['連線失敗', () => Promise.reject(new Error('network'))],
  ])('%s → 不算被拒', async (_name, respond) => {
    google.respond(respond);
    expect((await health(freshKey())).key).toBe('ok');
  });

  it('上次被拒、這次沒有結論 → 仍是 rejected', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const apiKey = freshKey();
    google.respond(invalidKey);
    await health(apiKey);
    google.respond(() => jsonOk({}, 500));
    vi.advanceTimersByTime(301_000);
    expect((await health(apiKey)).key).toBe('rejected');
  });
});

describe('GET /api/health — 不是金鑰字樣的拒絕', () => {
  it('403 帳單停用 → rejected', async () => {
    google.respond(() => jsonOk({ error: { status: 'PERMISSION_DENIED', details: [{ reason: 'BILLING_DISABLED' }] } }, 403));
    expect((await health(freshKey())).key).toBe('rejected');
  });
});

describe('GET /api/health — 同時進來的請求', () => {
  it('各自探測，不等待其他請求發起的探測', async () => {
    google.respond(invalidKey);
    const apiKey = freshKey();
    const results = await Promise.all([health(apiKey), health(apiKey), health(apiKey)]);
    expect(results.map((r) => r.key)).toEqual(['rejected', 'rejected', 'rejected']);
    expect(google.calls).toHaveLength(6);
  });

  it('D1 還沒回應時就已經在探測 Google', async () => {
    google.respond(({ url }) => accepted(url));
    let releaseD1 = () => {};
    const gate = new Promise<void>((resolve) => { releaseD1 = resolve; });
    const slow = { bind: () => slow, first: () => gate.then(() => ({ ok: 1 })) };
    const pending = health(freshKey(), { prepare: () => slow } as unknown as D1Database);
    try {
      await vi.waitFor(() => expect(google.calls).toHaveLength(2));
    } finally {
      releaseD1();
    }
    expect((await pending).status).toBe('healthy');
  });
});

describe('GET /api/health — 第一次探測就沒有結論', () => {
  it('回報 ok，只快取 30 秒，連續沒結論也不會拉長', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const apiKey = freshKey();
    google.respond(() => jsonOk({}, 500));
    expect((await health(apiKey)).key).toBe('ok');
    vi.advanceTimersByTime(29_000);
    await health(apiKey);
    expect(google.calls).toHaveLength(2);
    vi.advanceTimersByTime(2_000);
    expect((await health(apiKey)).key).toBe('ok');
    expect(google.calls).toHaveLength(4);
    google.respond(invalidKey);
    vi.advanceTimersByTime(31_000);
    expect((await health(apiKey)).key).toBe('rejected');
  });
});
