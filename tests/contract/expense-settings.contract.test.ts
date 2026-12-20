import { describe, it, expect, beforeAll } from 'vitest';
import type { z } from '@hono/zod-openapi';
import { createTestDb } from '../baseline/setup';
import { mockEnv, seedTrip, userIdFor } from '../baseline/helpers';
import { createApi, type Api } from '../baseline/http';
import { ApiError } from '../../src/schemas/common';
import { contractIssues, expectContract } from './support';
import * as S from '../../src/schemas/expense-settings';

const OWNER = 'es-owner@test.com';
const MEMBER = 'es-member@test.com';
const VIEWER = 'es-viewer@test.com';
const STRANGER = 'es-stranger@test.com';
const TRIP = 'es-trip';
const PUB = 'es-pub';

let db: D1Database;
let api: Api;

const hits = new Map<string, Set<number>>();

async function call(method: string, tmpl: string, url: string, opts: { as?: string | null; json?: unknown; scopes?: string[] } = {}): Promise<Response> {
  const res = await api.request(method, url, { ...(opts.as ? { as: opts.as } : {}), ...(opts.scopes ? { scopes: opts.scopes } : {}), json: opts.json });
  const key = `${method.toLowerCase()} ${tmpl}`;
  if (!hits.has(key)) hits.set(key, new Set());
  hits.get(key)!.add(res.status);
  return res;
}

beforeAll(async () => {
  db = await createTestDb();
  api = createApi({ env: mockEnv(db) });
  await seedTrip(db, { id: TRIP, owner: OWNER, published: 0 });
  await seedTrip(db, { id: PUB, owner: OWNER, published: 1 });
  for (const [email, role] of [[MEMBER, 'member'], [VIEWER, 'viewer'], [STRANGER, null]] as const) {
    await db.prepare('INSERT OR IGNORE INTO users (id, email, display_name) VALUES (?, ?, ?)').bind(userIdFor(email), email, email.split('@')[0]).run();
    if (role) {
      for (const t of [TRIP, PUB]) {
        await db.prepare('INSERT INTO trip_permissions (user_id, trip_id, role) VALUES (?, ?, ?)').bind(userIdFor(email), t, role).run();
      }
    }
  }
});

const good = <T>(schema: z.ZodTypeAny, body: T): T => { expectContract(schema, body); return body; };
const bad = <T>(schema: z.ZodTypeAny, body: T): T => { expect(contractIssues(schema, body), `文件 schema 應判定不合法：${JSON.stringify(body)}`).not.toEqual([]); return body; };

const settingsUrl = (t: string) => `/api/trips/${t}/expense-settings`;
const ST = '/api/trips/{id}/expense-settings';

describe('幣別清單', () => {
  const T = '/api/currencies';

  it('匿名可讀、可公開快取，內容是 ADR-0016 的 30 種幣別', async () => {
    const res = await call('GET', T, T);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toMatch(/^public, max-age=\d+/);
    const body = await res.json() as { items: { code: string; name: string; decimals: number; countries: string[] }[] };
    expectContract(S.CurrencyList, body);
    expect(body.items.map((c) => c.code)).toEqual([
      'TWD', 'JPY', 'KRW', 'HKD', 'MOP', 'CNY', 'THB', 'VND', 'SGD', 'MYR', 'PHP', 'IDR', 'KHR', 'USD', 'CAD',
      'AUD', 'NZD', 'EUR', 'GBP', 'CHF', 'CZK', 'HUF', 'DKK', 'SEK', 'NOK', 'ISK', 'TRY', 'AED', 'INR', 'MNT',
    ]);
    const integerOnly = body.items.filter((c) => c.decimals === 0).map((c) => c.code).sort();
    expect(integerOnly).toEqual(['CZK', 'HUF', 'IDR', 'ISK', 'JPY', 'KHR', 'KRW', 'MNT', 'NOK', 'SEK', 'TWD', 'VND']);
    expect(body.items.filter((c) => c.decimals !== 0).every((c) => c.decimals === 2)).toBe(true);
    const byCode = Object.fromEntries(body.items.map((c) => [c.code, c]));
    expect(byCode.TWD).toEqual({ code: 'TWD', name: '新台幣', decimals: 0, countries: ['TW'] });
    expect(byCode.USD!.countries).toEqual(['US', 'GU', 'MP', 'PW']);
    expect(byCode.EUR!.countries.slice().sort()).toEqual([
      'AT', 'BE', 'CY', 'DE', 'EE', 'ES', 'FI', 'FR', 'GR', 'HR', 'IE', 'IT', 'LT', 'LU', 'LV', 'MT', 'NL', 'PT', 'SI', 'SK',
    ]);
    const allCountries = body.items.flatMap((c) => c.countries);
    expect(new Set(allCountries).size).toBe(allCountries.length);
  });
});

describe('分帳設定：讀取', () => {
  it('還沒設定過的行程回預設值：本國幣別 TWD、旅行幣別為空、沒有結算幣別與匯率、version 0', async () => {
    const res = await call('GET', ST, settingsUrl(TRIP), { as: OWNER });
    expect(res.status).toBe(200);
    const body = await res.json();
    expectContract(S.ExpenseSettings, body);
    expect(body).toEqual({ tripId: TRIP, homeCurrency: 'TWD', travelCurrencies: [], settlementCurrency: null, rates: {}, version: 0, updatedAt: null, createdByBot: null, updatedByBot: null });
  });

  it('viewer、member 都讀得到', async () => {
    for (const who of [VIEWER, MEMBER]) {
      const res = await call('GET', ST, settingsUrl(TRIP), { as: who });
      expect(res.status, who).toBe(200);
      expectContract(S.ExpenseSettings, await res.json());
    }
  });

  it('只放行成員：匿名 401；非成員 403，已發布的行程也一樣', async () => {
    for (const t of [TRIP, PUB]) {
      const anon = await call('GET', ST, settingsUrl(t));
      expect(anon.status, t).toBe(401);
      expectContract(ApiError, await anon.json());
      const denied = await call('GET', ST, settingsUrl(t), { as: STRANGER });
      expect(denied.status, t).toBe(403);
      expectContract(ApiError, await denied.json());
    }
  });
});

describe('分帳設定：修改', () => {
  const W = 'es-write';
  beforeAll(async () => {
    await seedTrip(db, { id: W, owner: OWNER, published: 1 });
    for (const [email, role] of [[MEMBER, 'member'], [VIEWER, 'viewer']] as const) {
      await db.prepare('INSERT INTO trip_permissions (user_id, trip_id, role) VALUES (?, ?, ?)').bind(userIdFor(email), W, role).run();
    }
  });

  it('第一次修改帶 expectedVersion 0；之後依 version 遞增；只改送出的欄位', async () => {
    const first = good(S.ExpenseSettingsPatch, { expectedVersion: 0, travelCurrencies: ['JPY', 'KRW'] });
    const r1 = await call('PATCH', ST, settingsUrl(W), { as: OWNER, json: first });
    expect(r1.status).toBe(200);
    const b1 = await r1.json() as Record<string, unknown>;
    expectContract(S.ExpenseSettings, b1);
    expect(b1).toMatchObject({ tripId: W, homeCurrency: 'TWD', travelCurrencies: ['JPY', 'KRW'], settlementCurrency: null, rates: {}, version: 1 });
    expect(typeof b1.updatedAt).toBe('string');

    const second = good(S.ExpenseSettingsPatch, { expectedVersion: 1, settlementCurrency: 'TWD', rates: { JPY: '0.21', KRW: '0.0235' } });
    const r2 = await call('PATCH', ST, settingsUrl(W), { as: MEMBER, json: second });
    expect(r2.status).toBe(200);
    expect(await r2.json()).toMatchObject({ homeCurrency: 'TWD', travelCurrencies: ['JPY', 'KRW'], settlementCurrency: 'TWD', rates: { JPY: '0.21', KRW: '0.0235' }, version: 2 });

    const read = await call('GET', ST, settingsUrl(W), { as: VIEWER });
    expect(await read.json()).toMatchObject({ travelCurrencies: ['JPY', 'KRW'], settlementCurrency: 'TWD', rates: { JPY: '0.21', KRW: '0.0235' }, version: 2 });
  });

  it('expectedVersion 不符回 409 STALE_ENTRY，設定不變；沒設定過的行程帶非 0 也是 409', async () => {
    const before = await (await call('GET', ST, settingsUrl(W), { as: OWNER })).json() as { version: number };
    const stale = await call('PATCH', ST, settingsUrl(W), { as: OWNER, json: { expectedVersion: before.version - 1, travelCurrencies: ['JPY', 'KRW', 'THB'] } });
    expect(stale.status).toBe(409);
    const sb = await stale.json() as { error: { code: string } };
    expectContract(ApiError, sb);
    expect(sb.error.code).toBe('STALE_ENTRY');
    expect(await (await call('GET', ST, settingsUrl(W), { as: OWNER })).json()).toEqual(before);

    const fresh = await call('PATCH', ST, settingsUrl(TRIP), { as: OWNER, json: { expectedVersion: 3, travelCurrencies: ['JPY'] } });
    expect(fresh.status).toBe(409);
    expect((await fresh.json() as { error: { code: string } }).error.code).toBe('STALE_ENTRY');
  });

  it('viewer 與非成員不能改（403）；匿名 401', async () => {
    for (const who of [VIEWER, STRANGER]) {
      const res = await call('PATCH', ST, settingsUrl(W), { as: who, json: { expectedVersion: 2, travelCurrencies: ['THB'] } });
      expect(res.status, who).toBe(403);
      expectContract(ApiError, await res.json());
    }
    const anon = await call('PATCH', ST, settingsUrl(W), { json: { expectedVersion: 2 } });
    expect(anon.status).toBe(401);
    expectContract(ApiError, await anon.json());
    expect(await (await call('GET', ST, settingsUrl(W), { as: OWNER })).json()).toMatchObject({ travelCurrencies: ['JPY', 'KRW'], version: 2 });
  });
});

describe('分帳設定：驗證', () => {
  const V = 'es-validate';
  beforeAll(async () => {
    await seedTrip(db, { id: V, owner: OWNER, published: 0 });
    const r = await call('PATCH', ST, settingsUrl(V), { as: OWNER, json: { expectedVersion: 0, travelCurrencies: ['JPY', 'USD'], settlementCurrency: 'TWD', rates: { JPY: '0.21' } } });
    expect(r.status).toBe(200);
  });

  const reject = async (body: unknown) => {
    const res = await call('PATCH', ST, settingsUrl(V), { as: OWNER, json: body });
    expect(res.status, JSON.stringify(body)).toBe(400);
    const b = await res.json() as { error: { code: string } };
    expectContract(ApiError, b);
    expect(b.error.code).toBe('DATA_VALIDATION');
  };

  it('單一欄位不合法：文件 schema 與 api 都拒絕', async () => {
    for (const body of [
      { travelCurrencies: ['THB'] },
      { expectedVersion: -1, travelCurrencies: ['THB'] },
      { expectedVersion: 1.5, travelCurrencies: ['THB'] },
      { expectedVersion: '1', travelCurrencies: ['THB'] },
      { expectedVersion: 1, homeCurrency: 'XXX' },
      { expectedVersion: 1, homeCurrency: 'jpy' },
      { expectedVersion: 1, homeCurrency: null },
      { expectedVersion: 1, travelCurrencies: 'JPY' },
      { expectedVersion: 1, travelCurrencies: ['JPY', 'BTC'] },
      { expectedVersion: 1, settlementCurrency: 'BTC' },
      { expectedVersion: 1, rates: { JPY: 0.21 } },
      { expectedVersion: 1, rates: { JPY: '0' } },
      { expectedVersion: 1, rates: { JPY: '0.000' } },
      { expectedVersion: 1, rates: { JPY: '-0.2' } },
      { expectedVersion: 1, rates: { JPY: 'abc' } },
      { expectedVersion: 1, rates: { JPY: '1e3' } },
      { expectedVersion: 1, rates: { JPY: '.5' } },
      { expectedVersion: 1, rates: { JPY: '0.123456789' } },
      { expectedVersion: 1, rates: { BTC: '1' } },
    ]) {
      bad(S.ExpenseSettingsPatch, body);
      await reject(body);
    }
  });

  it('組合不合法：幣別重複、旅行幣別含本國幣別、結算幣別或匯率的幣別不在這趟的幣別裡、沒有結算幣別卻有匯率、沒有可修改的欄位', async () => {
    for (const body of [
      { expectedVersion: 1, travelCurrencies: ['JPY', 'JPY'] },
      { expectedVersion: 1, travelCurrencies: ['TWD', 'JPY'] },
      { expectedVersion: 1, homeCurrency: 'JPY' },
      { expectedVersion: 1, settlementCurrency: 'EUR' },
      { expectedVersion: 1, rates: { EUR: '35' } },
      { expectedVersion: 1, rates: { TWD: '1' } },
      { expectedVersion: 1, settlementCurrency: null },
      { expectedVersion: 1, travelCurrencies: ['USD'] },
      { expectedVersion: 1 },
      [],
    ]) {
      await reject(body);
    }
    const res = await call('PATCH', ST, settingsUrl(V), { as: OWNER, json: undefined });
    expect(res.status).toBe(400);
    expect(await (await call('GET', ST, settingsUrl(V), { as: OWNER })).json()).toMatchObject({
      homeCurrency: 'TWD', travelCurrencies: ['JPY', 'USD'], settlementCurrency: 'TWD', rates: { JPY: '0.21' }, version: 1,
    });
  });

  it('合法的組合：換結算幣別時一起換匯率；清掉結算幣別時一起清匯率；旅行幣別可以清空', async () => {
    const a = good(S.ExpenseSettingsPatch, { expectedVersion: 1, settlementCurrency: 'JPY', rates: { TWD: '4.7', USD: '150.25' } });
    const r1 = await call('PATCH', ST, settingsUrl(V), { as: OWNER, json: a });
    expect(r1.status).toBe(200);
    const b = good(S.ExpenseSettingsPatch, { expectedVersion: 2, travelCurrencies: [], settlementCurrency: null, rates: {} });
    const r2 = await call('PATCH', ST, settingsUrl(V), { as: OWNER, json: b });
    expect(r2.status).toBe(200);
    expect(await r2.json()).toMatchObject({ homeCurrency: 'TWD', travelCurrencies: [], settlementCurrency: null, rates: {}, version: 3 });
    const c = good(S.ExpenseSettingsPatch, { expectedVersion: 3, homeCurrency: 'HKD', travelCurrencies: ['JPY', 'TWD'] });
    const r3 = await call('PATCH', ST, settingsUrl(V), { as: OWNER, json: c });
    expect(r3.status).toBe(200);
    expect(await r3.json()).toMatchObject({ homeCurrency: 'HKD', travelCurrencies: ['JPY', 'TWD'], version: 4 });
  });
});

describe('分帳設定：權限邊界與行程連動', () => {
  it('不存在的行程讀取回 404', async () => {
    const res = await call('GET', ST, settingsUrl('es-missing'), { as: OWNER });
    expect(res.status).toBe(404);
    expectContract(ApiError, await res.json());
  });

  it('只有 trips:read 的第三方憑證讀得到、改不了；沒有 trips:read 連讀都不行', async () => {
    expect((await call('GET', ST, settingsUrl(TRIP), { as: OWNER, scopes: ['trips:read'] })).status).toBe(200);
    const w = await call('PATCH', ST, settingsUrl(TRIP), { as: OWNER, scopes: ['trips:read'], json: { expectedVersion: 0, travelCurrencies: ['JPY'] } });
    expect(w.status).toBe(403);
    expect((await call('GET', ST, settingsUrl(TRIP), { as: OWNER, scopes: ['favorites:read'] })).status).toBe(403);
  });

  it('已發布行程的匿名 GET /api/trips/:id 看不到任何幣別或匯率', async () => {
    const P = 'es-published-money';
    await seedTrip(db, { id: P, owner: OWNER, published: 1 });
    const w = await call('PATCH', ST, settingsUrl(P), { as: OWNER, json: { expectedVersion: 0, homeCurrency: 'HKD', travelCurrencies: ['JPY'], settlementCurrency: 'HKD', rates: { JPY: '0.0523' } } });
    expect(w.status).toBe(200);
    const res = await api.request('GET', `/api/trips/${P}`, {});
    expect(res.status).toBe(200);
    const text = await res.text();
    for (const needle of ['HKD', 'JPY', '0.0523', 'homeCurrency', 'home_currency', 'travelCurrencies', 'travel_currencies', 'settlement', 'rates']) {
      expect(text, needle).not.toContain(needle);
    }
  });

  it('刪除行程時分帳設定一起刪除', async () => {
    const D = 'es-delete';
    await seedTrip(db, { id: D, owner: OWNER, published: 0 });
    expect((await call('PATCH', ST, settingsUrl(D), { as: OWNER, json: { expectedVersion: 0, travelCurrencies: ['THB'] } })).status).toBe(200);
    expect((await api.request('DELETE', `/api/trips/${D}`, { as: OWNER })).status).toBe(200);
    await seedTrip(db, { id: D, owner: OWNER, published: 0 });
    expect(await (await call('GET', ST, settingsUrl(D), { as: OWNER })).json()).toMatchObject({ travelCurrencies: [], version: 0 });
  });
});

type Op = { requestBody?: unknown; security?: unknown[]; responses?: Record<string, { content?: unknown }> };
const EXPECTED = [
  { method: 'get', path: '/api/currencies', body: false, security: undefined },
  { method: 'get', path: ST, body: false, security: [{ bearerAuth: [] }] },
  { method: 'patch', path: ST, body: true, security: [{ bearerAuth: [] }] },
];

describe('/openapi.json 對分帳設定與幣別清單都有完整文件', () => {
  let paths: Record<string, Record<string, Op>>;
  beforeAll(async () => {
    const res = await api.request('GET', '/openapi.json', {});
    paths = ((await res.json()) as { paths: typeof paths }).paths;
  });

  it('路由存在、security 與認證模式一致、寫入有 requestBody、成功回應有 schema', () => {
    for (const e of EXPECTED) {
      const op = paths[e.path]?.[e.method];
      expect(op, `${e.method} ${e.path} 缺文件`).toBeDefined();
      expect(op!.security, `${e.method} ${e.path} security`).toEqual(e.security);
      if (e.body) expect(op!.requestBody).toBeDefined();
      else expect(op!.requestBody).toBeUndefined();
      const ok = Object.entries(op!.responses ?? {}).filter(([c, r]) => c.startsWith('2') && r.content);
      expect(ok.length).toBeGreaterThan(0);
    }
  });

  it('文件列出的每個狀態碼都被實際觸發過', () => {
    for (const e of EXPECTED) {
      const op = paths[e.path]?.[e.method];
      const got = hits.get(`${e.method} ${e.path}`) ?? new Set<number>();
      for (const code of Object.keys(op?.responses ?? {})) {
        expect(got.has(Number(code)), `${e.method} ${e.path} 文件列 ${code} 但測試沒觸發`).toBe(true);
      }
    }
  });
});
