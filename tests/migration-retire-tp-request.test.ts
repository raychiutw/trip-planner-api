import { describe, it, expect, afterEach } from 'vitest';
import { createApp } from '../src/app';
import type { Env } from '../src/env';
import { createD1 } from './support/d1';
import { storedId, tokenId } from './support/oauth-token';

let d1: ReturnType<typeof createD1>;
afterEach(() => d1?.close());

const TP = 'tripline-tp-request';
const HOUR = 3600_000;

function seedBeforeRetire() {
  d1 = createD1({ through: 109 });
  const raw = d1.raw;
  raw.prepare("INSERT INTO users (id, email) VALUES ('u1', 'owner@example.com')").run();
  raw.prepare(
    `INSERT INTO client_apps (client_id, client_type, app_name, redirect_uris, allowed_scopes, status)
     VALUES (?, 'confidential', 'Tripline AI', '[]', '["openid","profile"]', 'active'),
            ('partner', 'public', 'Partner', '["https://p.example/cb"]', '["openid"]', 'active')`,
  ).run(TP);
  const model = (name: string, id: string, payload: Record<string, unknown>) =>
    raw.prepare('INSERT INTO oauth_models (name, id, payload, expires_at) VALUES (?, ?, ?, ?)').run(name, storedId(name, id), JSON.stringify(payload), Date.now() + HOUR);
  model('Consent', `u1:${TP}`, { user_id: 'u1', client_id: TP, scopes: ['openid', 'profile'], grantedAt: 1 });
  model('AccessToken', 'tp-restricted', { client_id: TP, user_id: 'u1', scopes: [], grantId: 'g-tp', restrict_trip: 'trip-1' });
  model('RefreshToken', 'tp-refresh', { client_id: TP, user_id: 'u1', scopes: [], grantId: 'g-tp' });
  model('Consent', 'u1:partner', { user_id: 'u1', client_id: 'partner', scopes: ['openid'], grantedAt: 2 });
  model('AccessToken', 'partner-tok', { client_id: 'partner', user_id: 'u1', scopes: ['openid'], grantId: 'g-p' });
  model('AccessToken', 'web-tok', { client_id: 'tripline-web', user_id: 'u1', scopes: ['openid', 'profile', 'email'], grantId: 'g-w' });
}

const env = () => ({ DB: d1.db, ALLOWED_ORIGINS: '' } as Env);
const get = (path: string, token: string) => createApp().request(path, { headers: { Authorization: `Bearer ${token}` } }, env());

describe('0110 停用 tripline-tp-request', () => {
  it('已連結的應用程式清單不再列出 tripline-tp-request；其他應用不受影響', async () => {
    seedBeforeRetire();
    const list = async () =>
      ((await (await get('/api/account/connected-apps', 'web-tok')).json()) as { apps: Array<{ client_id: string; status: string }> }).apps
        .map((a) => [a.client_id, a.status])
        .sort();
    expect(await list()).toEqual([['partner', 'active'], [TP, 'active']]);

    d1.applyMigrationsAfter(109);

    expect(await list()).toEqual([['partner', 'active']]);
  });

  it('既有 tp-request token 失效（401）；其他 client 的 token 照常', async () => {
    seedBeforeRetire();
    expect((await get('/api/my-trips', 'tp-restricted')).status).toBe(200);

    d1.applyMigrationsAfter(109);

    expect((await get('/api/my-trips', 'tp-restricted')).status).toBe(401);
    expect((await get('/api/my-trips', 'partner-tok')).status).toBe(200);
  });

  it('不刪除既有授權資料：tp-request 的同意與 token 列保留', () => {
    seedBeforeRetire();
    d1.applyMigrationsAfter(109);
    const left = d1.raw.prepare("SELECT name, id FROM oauth_models WHERE json_extract(payload, '$.client_id') = ? ORDER BY name").all(TP);
    expect(left).toEqual([
      { name: 'AccessToken', id: tokenId('tp-restricted') },
      { name: 'Consent', id: `u1:${TP}` },
      { name: 'RefreshToken', id: tokenId('tp-refresh') },
    ]);
  });

  it('client 停用（suspended），不能再被授權或簽發 token；資料列保留供稽核', () => {
    seedBeforeRetire();
    d1.applyMigrationsAfter(109);
    const row = d1.raw.prepare('SELECT status FROM client_apps WHERE client_id = ?').get(TP) as { status: string } | undefined;
    expect(row?.status).toBe('suspended');
    const partner = d1.raw.prepare("SELECT status FROM client_apps WHERE client_id = 'partner'").get() as { status: string };
    expect(partner.status).toBe('active');
  });

  it('全新資料庫（沒有 tp-request）套用也不出錯', () => {
    d1 = createD1({ through: Infinity });
    expect(d1.raw.prepare('SELECT COUNT(*) AS n FROM client_apps WHERE client_id = ?').get(TP)).toEqual({ n: 0 });
  });
});
