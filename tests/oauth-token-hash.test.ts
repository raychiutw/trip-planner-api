/**
 * #114：秘密型 oauth_models（AccessToken／RefreshToken／AuthorizationCode／PasswordReset／EmailVerification）
 * 的 id 只存 `h1:` ＋ SHA-256（base64url），明文不落地；送進來的值若本身就是 `h1:` 開頭一律視為無效，
 * 避免拿到資料庫內容的人把雜湊值直接當 token 用。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createApp } from '../src/app';
import type { Env } from '../src/env';
import { resolveMcpOAuthToken } from '../src/lib/mcp-oauth-token';
import { D1Adapter } from '../src/lib/oauth-d1-adapter';
import { createD1 } from './support/d1';

// 'abc' 的 SHA-256 base64url（FIPS 180-2 測試向量 ba7816bf…15ad 轉 base64url），獨立於實作的已知值。
const ABC_ID = 'h1:ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0';
const SECRET_MODELS = ['AccessToken', 'RefreshToken', 'AuthorizationCode', 'PasswordReset', 'EmailVerification'];

let d1: ReturnType<typeof createD1>;
beforeEach(() => { d1 = createD1(); });
afterEach(() => d1.close());

const ids = (name: string) =>
  (d1.raw.prepare('SELECT id FROM oauth_models WHERE name = ?').all(name) as Array<{ id: string }>).map((r) => r.id);

describe('D1Adapter：秘密型 model 只存雜湊', () => {
  it.each(SECRET_MODELS)('%s：upsert 存 h1: 雜湊，用明文 find 得到', async (name) => {
    const a = new D1Adapter(d1.db, name);
    await a.upsert('abc', { grantId: 'g' }, 60);
    expect(ids(name)).toEqual([ABC_ID]);
    expect(await a.find('abc')).toEqual({ grantId: 'g' });
  });

  it.each(SECRET_MODELS)('%s：拿資料庫裡的雜湊值當 token 一律查無', async (name) => {
    const a = new D1Adapter(d1.db, name);
    await a.upsert('abc', { grantId: 'g' }, 60);
    expect(await a.find(ABC_ID)).toBeUndefined();
    expect(await a.consume(ABC_ID)).toBe(false);
    await a.destroy(ABC_ID);
    expect(ids(name)).toEqual([ABC_ID]);
  });

  it('upsert 拒絕 h1: 開頭的 id（呼叫端錯誤，不寫入）', async () => {
    await expect(new D1Adapter(d1.db, 'AccessToken').upsert('h1:x', {}, 60)).rejects.toThrow();
    expect(ids('AccessToken')).toEqual([]);
  });

  it('consume／destroy 用明文作用在雜湊列', async () => {
    const a = new D1Adapter(d1.db, 'RefreshToken');
    await a.upsert('abc', { grantId: 'g' }, 60);
    expect(await a.consume('abc')).toBe(true);
    expect(await a.consume('abc')).toBe(false);
    await a.destroy('abc');
    expect(ids('RefreshToken')).toEqual([]);
  });

  it('storeIssuedPair：以明文 source 換發，新的 access／refresh 都存雜湊', async () => {
    const code = new D1Adapter(d1.db, 'AuthorizationCode');
    await code.upsert('abc', { grantId: 'g' }, 60);
    expect(await code.consume('abc')).toBe(true);
    expect(await code.storeIssuedPair('abc', { grantId: 'g' }, { id: 'acc-1', expiresIn: 60 }, { id: 'ref-1', expiresIn: 60 })).toBe(true);
    expect(ids('AccessToken')).toEqual([expect.stringMatching(/^h1:[A-Za-z0-9_-]{43}$/)]);
    expect(ids('RefreshToken')).toEqual([expect.stringMatching(/^h1:[A-Za-z0-9_-]{43}$/)]);
    expect(await new D1Adapter(d1.db, 'AccessToken').find('acc-1')).toEqual({ grantId: 'g' });
    expect(await new D1Adapter(d1.db, 'RefreshToken').find('ref-1')).toEqual({ grantId: 'g' });
  });

  it('非秘密型 model（Consent）id 照原樣存', async () => {
    await new D1Adapter(d1.db, 'Consent').upsert('u1:web', { scopes: [] }, 60);
    expect(ids('Consent')).toEqual(['u1:web']);
  });
});

describe('資源端點認證：Bearer／DPoP', () => {
  let env: Env;
  beforeEach(async () => {
    env = { DB: d1.db, ALLOWED_ORIGINS: '' } as Env;
    d1.raw.prepare("INSERT INTO users (id, email) VALUES ('u1', 'a@example.com')").run();
    await new D1Adapter(d1.db, 'AccessToken').upsert('abc', { client_id: 'web', user_id: 'u1', scopes: ['openid'], grantId: 'g' }, 3600);
  });
  const me = (token: string) => createApp().request('/api/account/sessions', { headers: { Authorization: `Bearer ${token}` } }, env);

  it('明文 token 通過', async () => {
    expect((await me('abc')).status).toBe(200);
  });

  it('把資料庫裡的雜湊值當 Bearer → 401', async () => {
    expect((await me(ABC_ID)).status).toBe(401);
  });

  it('資料庫裡殘留的明文列（切換前的舊 token）不再有效', async () => {
    d1.raw.prepare("INSERT INTO oauth_models (name, id, payload, expires_at) VALUES ('AccessToken', 'legacy', ?, ?)")
      .run(JSON.stringify({ client_id: 'web', user_id: 'u1', scopes: ['openid'], grantId: 'g2' }), Date.now() + 3600_000);
    expect((await me('legacy')).status).toBe(401);
  });
});

describe('/mcp 的 OAuth token 解析', () => {
  const RESOURCE = 'https://api.example.com/mcp';
  beforeEach(async () => {
    d1.raw.prepare("INSERT INTO users (id, email) VALUES ('u1', 'a@example.com')").run();
    await new D1Adapter(d1.db, 'AccessToken').upsert('abc', { client_id: 'web', user_id: 'u1', scopes: ['trips:read'], grantId: 'g', aud: RESOURCE }, 3600);
  });

  it('用明文 token 找得到雜湊列', async () => {
    expect(await resolveMcpOAuthToken(d1.db, 'abc', RESOURCE)).toMatchObject({ userId: 'u1', grantId: 'g' });
  });

  it('把資料庫裡的雜湊值當 token → null', async () => {
    expect(await resolveMcpOAuthToken(d1.db, ABC_ID, RESOURCE)).toBeNull();
  });

  it('資料庫裡殘留的明文列不再有效', async () => {
    d1.raw.prepare("INSERT INTO oauth_models (name, id, payload, expires_at) VALUES ('AccessToken', 'legacy', ?, ?)")
      .run(JSON.stringify({ client_id: 'web', user_id: 'u1', scopes: ['trips:read'], grantId: 'g2', aud: RESOURCE }), Date.now() + 3600_000);
    expect(await resolveMcpOAuthToken(d1.db, 'legacy', RESOURCE)).toBeNull();
  });
});
