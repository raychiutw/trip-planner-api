import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createApp } from '../src/app';
import type { Env } from '../src/env';
import { createD1 } from './support/d1';
import { tokenId } from './support/oauth-token';

let d1: ReturnType<typeof createD1>;
afterEach(() => d1?.close());
const env = () => ({ DB: d1.db, ALLOWED_ORIGINS: '' } as Env);
const get = (path: string, token: string) => createApp().request(path, { headers: { Authorization: `Bearer ${token}` } }, env());

function seed(clientId: string) {
  d1 = createD1();
  const raw = d1.raw;
  raw.prepare("INSERT INTO users (id, email) VALUES ('u1', 'owner@example.com')").run();
  raw.prepare(`INSERT INTO client_apps (client_id, client_type, app_name, redirect_uris, allowed_scopes, status)
    VALUES (?, 'confidential', 'Old AI', '[]', '["openid","profile"]', 'active')`).run(clientId);
  raw.prepare("INSERT INTO pois (id, type, name) VALUES (9001, 'attraction', 'p')").run();
  raw.prepare("INSERT INTO poi_favorites (user_id, poi_id) VALUES ('u1', 9001)").run();
  for (const id of ['trip-a', 'trip-b']) {
    raw.prepare("INSERT INTO trips (id, name, owner_user_id, published) VALUES (?, ?, 'u1', 0)").run(id, id);
    raw.prepare("INSERT INTO trip_permissions (user_id, trip_id, role) VALUES ('u1', ?, 'owner')").run(id);
  }
  raw.prepare("INSERT INTO oauth_models (name, id, payload, expires_at) VALUES ('AccessToken', ?, ?, ?)")
    .run(tokenId('stale'), JSON.stringify({ client_id: clientId, user_id: 'u1', scopes: [], grantId: 'g', restrict_trip: 'trip-a' }), Date.now() + 3600_000);
}

const TP = 'tripline-tp-request';
const suspend = () => d1.raw.exec(readFileSync(join(__dirname, '..', 'migrations', '0110_retire_tp_request_client.sql'), 'utf8'));

describe('舊版限單一行程 token（payload 仍帶 restrict_trip）', () => {
  it('tripline-tp-request client 已依 migration 0110 停用：打 my-trips／收藏／行程 一律 401', async () => {
    seed(TP);
    suspend();
    for (const path of ['/api/my-trips', '/api/poi-favorites', '/api/trips/trip-b']) {
      expect((await get(path, 'stale')).status, path).toBe(401);
    }
  });

  it('非停用 client、無 trips:* scope：他行程的內容讀取（行程、天）fail closed 403', async () => {
    seed('old-ai');
    for (const path of ['/api/trips/trip-b', '/api/trips/trip-b/days', '/api/trips/trip-a']) {
      expect((await get(path, 'stale')).status, path).toBe(403);
    }
  });
});
