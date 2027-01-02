/**
 * 對外發佈的契約（docs/api-contract.md）：Web、Agent、App 直接讀正式環境的 `GET /openapi.json`，用版本與 SHA-256 判斷自己的副本有沒有落後。
 * 這裡守住比對成立的前提：不用登入、同一份程式每次產出逐位元相同，而且不受部署環境的設定影響。
 * `info.version` 等於 package.json 由 version.test.ts 守。
 */
import { expect, it } from 'vitest';
import { createApp } from '../src/app';
import type { Env } from '../src/env';

const fetchContract = (env: Partial<Env>, origin: string) => createApp().request(`${origin}/openapi.json`, {}, env as Env);

it('不帶任何憑證就讀得到 JSON', async () => {
  const res = await fetchContract({}, 'https://api.example');
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toMatch(/^application\/json/);
});

it('stage 與正式環境的設定不同，契約仍逐位元相同（雜湊才能代表內容）', async () => {
  const stage = await fetchContract({ ENVIRONMENT: 'preview', PUBLIC_ORIGIN: 'https://stage.example', APP_VERSION: '9.9.9', GIT_SHA: 'aaa' }, 'https://stage.example');
  const production = await fetchContract({ ENVIRONMENT: 'production', PUBLIC_ORIGIN: 'https://api.example', GIT_SHA: 'bbb' }, 'https://api.example');
  expect(await stage.text()).toBe(await production.text());
});
