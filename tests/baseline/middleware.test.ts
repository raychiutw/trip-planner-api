/**
 * _middleware.ts 行為測試 — 走 HTTP 邊界（tests/api/http.ts）
 *
 * 原本直接呼叫 middleware 匯出的 isAllowedOrigin / checkCsrf / checkCompanionScope / detectSource（checkCompanionScope 已隨請求流程退場移除）。
 * 行為變更：isAllowedOrigin / checkCsrf 已移除（新 api 沒有 cookie session、不需 CSRF；Origin 改由全域 cors
 * 白名單處理，測試在 tests/cors.test.ts），對應 describe 在此刪除。
 * 經真實路由派送時 middleware 本來就會跑，所以改成發真實請求、斷言回應與 api_logs 的資料變化：
 *   - isAllowedOrigin / checkCsrf：以 Origin 為唯一變因，看是否被 403（PERM_DENIED）擋下。
 *   - detectSource：打一個必為 4xx 的請求，看 api_logs.source 欄位。
 *
 * http.ts 的派送先跑 middleware 再找 route，所以沒有對應 route / method handler 的路徑也看得到 middleware 的決定。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createTestDb, disposeMiniflare } from './setup';
import { mockEnv } from './helpers';
import { createApi, type Api } from './http';
import { serviceToken } from './service-token';

const BASE = 'https://test.com';

let db: D1Database;
let api: Api;

beforeAll(async () => {
  db = await createTestDb();
  api = createApi({ env: mockEnv(db) });
});

afterAll(async () => {
  await db.prepare("DELETE FROM api_logs WHERE path LIKE '/api/trips/mw-src-%'").run();
  await disposeMiniflare();
});

describe('X-Request-Scope: companion（請求流程退場後沒有任何特殊處理）', () => {
  it('帶 companion header 的請求照一般認證處理，不會被路徑白名單擋下', async () => {
    const res = await api.request('DELETE', `${BASE}/api/trips/test-trip`, { headers: { 'X-Request-Scope': 'companion' } });
    expect(res.status).toBe(401);
  });
});

describe('detectSource（api_logs.source 的來源分類）', () => {
  let seq = 0;
  /** 對一個必為 4xx 的唯一路徑發請求，回傳 middleware 寫進 api_logs 的 source（沒寫＝null）。 */
  async function loggedSource(headers: Record<string, string>, route = '/api/trips/mw-src-X/days'): Promise<string | null> {
    // query 參數讓每次請求的 path 之外仍可區分；api_logs 只存 pathname，所以用 id 當唯一鍵
    const path = route.replace('X', `${Date.now()}-${seq++}`);
    const res = await api.get(`${BASE}${path}`, { headers });
    expect(res.status).toBeGreaterThanOrEqual(400);
    const row = await db
      .prepare('SELECT source FROM api_logs WHERE path = ? ORDER BY id DESC LIMIT 1')
      .bind(new URL(path, BASE).pathname)
      .first<{ source: string }>();
    return row?.source ?? null;
  }

  it('scheduler: X-Tripline-Source header → scheduler', async () => {
    expect(await loggedSource({ 'X-Tripline-Source': 'scheduler' })).toBe('scheduler');
  });


  it('X-Request-Scope: companion 不再是來源分類：匿名仍是 anonymous（4xx 不寫 log）、已驗證的 service token 仍是 service_token', async () => {
    expect(await loggedSource({ 'X-Request-Scope': 'companion' })).toBeNull();
    const token = await serviceToken(db, ['ops:poi']);
    expect(await loggedSource({ 'X-Request-Scope': 'companion', Authorization: `Bearer ${token}` }, '/api/admin/maps-settings?x=X')).toBe('service_token');
  });

  // 行為變更：舊入口以 CF-Access-Client-* header／CF_Authorization cookie 分類；新 api 沒有這兩者，
  // 改依驗證後的 bearer：service token → service_token、使用者 token → user_jwt。
  it('service_token: 已驗證的 service token → service_token', async () => {
    const token = await serviceToken(db, ['ops:poi']);
    // admin 路由（本組）：ops scope 不符 → 403，是「已驗證身分的 4xx」，會寫 api_logs
    expect(await loggedSource({ Authorization: `Bearer ${token}` }, '/api/admin/maps-settings?x=X')).toBe('service_token');
  });

  it('user_jwt: 已驗證的使用者 token → user_jwt', async () => {
    const token = await api.tokenFor('mw-src-user@test.com');
    expect(await loggedSource({ Authorization: `Bearer ${token}` }, '/api/admin/maps-settings?x=X')).toBe('user_jwt');
  });

  it('偽造的 Authorization（驗證失敗）→ anonymous，401 不寫 log', async () => {
    expect(await loggedSource({ Authorization: 'Bearer forged-token' })).toBeNull();
  });

  it('舊的 CF-Access-Client-* header 不再被承認 → anonymous（4xx 屬 bot 雜訊，不寫 log）', async () => {
    expect(await loggedSource({ 'CF-Access-Client-Id': 'id', 'CF-Access-Client-Secret': 'secret' })).toBeNull();
  });

  it('anonymous: 完全沒帶任何 auth → anonymous（4xx 屬 bot 雜訊，不寫 log）', async () => {
    expect(await loggedSource({})).toBeNull();
  });
});
