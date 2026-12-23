/** OG 預覽端點（trip-planner#1627）：公開、唯讀、只回連結預覽需要的最小欄位。 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createApp } from '../src/app';
import type { Env } from '../src/env';
import { hashToken } from '../src/lib/share';
import { createD1 } from './support/d1';

const app = createApp();
const TOKEN = 'og-share-token-0123456789abcdef';
let d1: ReturnType<typeof createD1>;
let env: Env;

beforeEach(async () => {
  d1 = createD1();
  env = { DB: d1.db, ALLOWED_ORIGINS: '' } as Env;
  d1.raw.prepare("INSERT INTO users (id, email, display_name) VALUES ('u1', 'a@example.com', 'Owner')").run();
  d1.raw.prepare("INSERT INTO trips (id, name, title, countries, published, owner_user_id) VALUES ('t1', 'okinawa', '沖繩自駕', 'JP', 1, 'u1')").run();
  ['那霸', '恩納', '名護', '本部'].forEach((name, i) => {
    d1.raw.prepare('INSERT INTO trip_destinations (trip_id, dest_order, name) VALUES (?, ?, ?)').run('t1', i, name);
  });
  ['2026-07-02', '2026-07-01', '2026-07-03'].forEach((date, i) => {
    d1.raw.prepare('INSERT INTO trip_days (trip_id, day_num, date) VALUES (?, ?, ?)').run('t1', i + 1, date);
  });
  d1.raw.prepare("INSERT INTO trip_shares (trip_id, token_hash, created_by) VALUES ('t1', ?, 'u1')").run(await hashToken(TOKEN));
});
afterEach(() => d1.close());

const get = (path: string, headers: Record<string, string> = {}, e: Env = env) => app.request(path, { headers }, e);

const PREVIEW = {
  name: '沖繩自駕',
  countries: 'JP',
  destinations: ['那霸', '恩納', '名護'],
  startDate: '2026-07-01',
  endDate: '2026-07-03',
};

describe('GET /api/og/share/:token', () => {
  it('匿名取得的回應只有名稱、國家、前三個目的地與日期起訖', async () => {
    const res = await get(`/api/og/share/${TOKEN}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(PREVIEW);
  });

  it.each([
    ['已撤銷', "UPDATE trip_shares SET revoked_at = datetime('now')"],
    ['已過期', 'UPDATE trip_shares SET expires_at = 1'],
  ])('%s的分享回 404', async (_label, sql) => {
    d1.raw.exec(sql);
    expect((await get(`/api/og/share/${TOKEN}`)).status).toBe(404);
  });

  it('不計瀏覽次數，同一 IP 超過分享檢視的每日上限仍可用', async () => {
    const headers = { 'CF-Connecting-IP': '203.0.113.7' };
    for (let i = 0; i < 205; i++) expect((await get(`/api/og/share/${TOKEN}`, headers)).status).toBe(200);
    expect(d1.raw.prepare('SELECT view_count FROM trip_shares').get()).toEqual({ view_count: 0 });
    expect(d1.raw.prepare('SELECT COUNT(*) AS n FROM rate_limit_buckets').get()).toEqual({ n: 0 });
  });

  it('格式不合法的 token 不查資料庫就回 404', async () => {
    const queries: string[] = [];
    const db = { prepare: (sql: string) => { queries.push(sql); return d1.db.prepare(sql); } } as unknown as D1Database;
    const res = await get('/api/og/share/short', {}, { ...env, DB: db });
    expect(res.status).toBe(404);
    expect(queries).toEqual([]);
  });
});

describe('GET /api/og/trips/:id', () => {
  it('匿名取得已公開行程的相同欄位', async () => {
    const res = await get('/api/og/trips/t1');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(PREVIEW);
  });

  it('未公開與不存在的行程回一樣的 404，帶 bearer 也一樣', async () => {
    d1.raw.exec('UPDATE trips SET published = 0');
    const hidden = await get('/api/og/trips/t1');
    const missing = await get('/api/og/trips/nope');
    expect([hidden.status, missing.status]).toEqual([404, 404]);
    expect(await hidden.json()).toEqual(await missing.json());
    expect((await get('/api/og/trips/t1', { Authorization: 'Bearer whatever' })).status).toBe(404);
  });
});

describe('OG 預覽的快取與文件', () => {
  it('成功回應可公開快取 300 秒，404 不快取', async () => {
    for (const path of [`/api/og/share/${TOKEN}`, '/api/og/trips/t1']) {
      expect((await get(path)).headers.get('Cache-Control'), path).toBe('public, max-age=300');
    }
    expect((await get('/api/og/trips/nope')).headers.get('Cache-Control')).toBe('no-store');
  });

  it('OpenAPI 列出兩個公開端點與回應欄位', async () => {
    const spec = (await (await get('/openapi.json')).json()) as {
      paths: Record<string, Record<string, { security?: unknown[]; responses: Record<string, { content?: Record<string, { schema: { $ref?: string } }> }> }>>;
      components: { schemas: Record<string, { properties: Record<string, unknown> }> };
    };
    for (const path of ['/api/og/share/{token}', '/api/og/trips/{id}']) {
      const op = spec.paths[path]!.get!;
      expect(op.security, path).toBeUndefined();
      expect(op.responses['404'], path).toBeDefined();
      expect(op.responses['200']!.content!['application/json']!.schema.$ref, path).toBe('#/components/schemas/Og_Preview');
    }
    expect(Object.keys(spec.components.schemas.Og_Preview!.properties).sort()).toEqual(Object.keys(PREVIEW).sort());
  });
});
