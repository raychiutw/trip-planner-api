/**
 * #1868：非委派的 bearer token 讀寫「我的行程」與收藏，要跟讀單一行程同一規則——要有 trips:read。
 * 開發者自行註冊的應用（/api/dev/apps）只能拿到 openid／profile／email／offline_access，
 * 它的 token 只該做身分識別，不能列出使用者的行程與收藏。
 */
import { describe, it, expect, afterEach } from 'vitest';
import { createApp } from '../src/app';
import type { Env } from '../src/env';
import { createD1 } from './support/d1';
import { tokenId } from './support/oauth-token';

let d1: ReturnType<typeof createD1>;
afterEach(() => d1?.close());
const env = () => ({ DB: d1.db, ALLOWED_ORIGINS: '' } as Env);
const call = (method: string, path: string, token: string, body?: unknown) =>
  createApp().request(path, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }, env());

function seed() {
  d1 = createD1();
  const raw = d1.raw;
  raw.prepare("INSERT INTO users (id, email) VALUES ('u1', 'owner@example.com')").run();
  raw.prepare(`INSERT INTO client_apps (client_id, client_type, app_name, redirect_uris, allowed_scopes, status, first_party)
    VALUES ('dev-app', 'public', 'Dev App', '[]', '["openid","profile","email","offline_access"]', 'active', 0)`).run();
  // tripline-mobile（第一方）由 migration 建好，不另外插入。
  raw.prepare("INSERT INTO pois (id, type, name) VALUES (9001, 'attraction', 'p'), (9002, 'attraction', 'q')").run();
  raw.prepare("INSERT INTO poi_favorites (id, user_id, poi_id) VALUES (1, 'u1', 9001)").run();
  raw.prepare("INSERT INTO trips (id, name, owner_user_id, published) VALUES ('trip-a', 'trip-a', 'u1', 0)").run();
  raw.prepare("INSERT INTO trip_permissions (user_id, trip_id, role) VALUES ('u1', 'trip-a', 'owner')").run();
  const token = (id: string, clientId: string, scopes: string[]) =>
    raw.prepare("INSERT INTO oauth_models (name, id, payload, expires_at) VALUES ('AccessToken', ?, ?, ?)")
      .run(tokenId(id), JSON.stringify({ client_id: clientId, user_id: 'u1', scopes, grantId: `g-${id}` }), Date.now() + 3600_000);
  token('dev', 'dev-app', ['openid', 'profile', 'email', 'offline_access']);
  token('app', 'tripline-mobile', ['openid', 'profile', 'email', 'offline_access', 'trips:read', 'trips:write']);
}

describe('#1868 非委派 bearer token 沒有 trips:read', () => {
  it('GET /api/my-trips 回空清單', async () => {
    seed();
    const res = await call('GET', '/api/my-trips', 'dev');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });

  it('收藏的讀、寫、刪、加入行程一律 403', async () => {
    seed();
    const cases: [string, string, unknown?][] = [
      ['GET', '/api/poi-favorites'],
      ['POST', '/api/poi-favorites', { poiId: 9002 }],
      ['DELETE', '/api/poi-favorites/1'],
      ['POST', '/api/poi-favorites/1/add-to-trip', { tripId: 'trip-a', dayNum: 1 }],
    ];
    for (const [m, p, b] of cases) {
      expect((await call(m, p, 'dev', b)).status, `${m} ${p}`).toBe(403);
    }
    expect(d1.raw.prepare('SELECT COUNT(*) n FROM poi_favorites').get()).toEqual({ n: 1 });
  });
});

describe('#1868 第一方 App token（有 trips:read）照常可用', () => {
  it('列得到行程與收藏', async () => {
    seed();
    const trips = await (await call('GET', '/api/my-trips', 'app')).json() as { tripId: string }[];
    expect(trips.map((t) => t.tripId)).toEqual(['trip-a']);
    const fav = await call('GET', '/api/poi-favorites', 'app');
    expect(fav.status).toBe(200);
  });
});
