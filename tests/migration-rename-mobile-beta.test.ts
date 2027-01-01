/**
 * 0112：行動端 UAT client 改名為 Beta（raychiutw/trip-planner.flutter#687 的 Tripline Beta）。
 * tripline-mobile-uat → tripline-mobile-beta，回跳 /mobile/uat/oauth/callback → /mobile/beta/oauth/callback。
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createD1 } from './support/d1';
import { storedId, tokenId } from './support/oauth-token';

let d1: ReturnType<typeof createD1>;
afterEach(() => d1?.close());

const UAT = 'tripline-mobile-uat';
const BETA = 'tripline-mobile-beta';
const UAT_CB = 'https://trip-planner-dby.pages.dev/mobile/uat/oauth/callback';
const BETA_CB = 'https://trip-planner-dby.pages.dev/mobile/beta/oauth/callback';
const OPERATOR_CB = 'https://operator.example/cb';
const FILE = path.join(__dirname, '../migrations/0112_rename_mobile_uat_client_to_beta.sql');

type ClientRow = { client_id: string; client_type: string; app_name: string; redirect_uris: string; allowed_scopes: string; status: string; first_party: number };
const client = (id: string) =>
  d1.raw.prepare('SELECT client_id, client_type, app_name, redirect_uris, allowed_scopes, status, first_party FROM client_apps WHERE client_id = ?').get(id) as ClientRow | undefined;
const models = () =>
  (d1.raw.prepare("SELECT id, json_extract(payload, '$.client_id') AS c FROM oauth_models ORDER BY id").all() as Array<{ id: string; c: string }>).map((r) => `${r.c}:${r.id}`);

function seedBefore() {
  d1 = createD1({ through: 111 });
  const raw = d1.raw;
  raw.prepare("INSERT INTO users (id, email) VALUES ('u1', 'owner@example.com')").run();
  // 營運端自加的 redirect 要保留
  raw.prepare("UPDATE client_apps SET redirect_uris = json_insert(redirect_uris, '$[#]', ?) WHERE client_id = ?").run(OPERATOR_CB, UAT);
  const model = (name: string, id: string, clientId: string) =>
    raw.prepare('INSERT INTO oauth_models (name, id, payload, expires_at) VALUES (?, ?, ?, ?)').run(
      name, storedId(name, id), JSON.stringify({ client_id: clientId, user_id: 'u1', scopes: ['openid'], grantId: `g-${id}` }), Date.now() + 3600_000,
    );
  model('Consent', `u1:${UAT}`, UAT);
  model('AccessToken', 'uat-tok', UAT);
  model('RefreshToken', 'uat-refresh', UAT);
  model('AccessToken', 'prod-tok', 'tripline-mobile');
}

describe('0112 tripline-mobile-uat 改名 tripline-mobile-beta', () => {
  it('同一列改名：client_id、名稱、回跳換成 beta，其餘欄位（scope、first_party、狀態、營運端自加的 redirect）不變', () => {
    seedBefore();
    const before = client(UAT)!;
    expect(JSON.parse(before.redirect_uris)).toEqual([UAT_CB, OPERATOR_CB]);

    d1.applyMigrationsAfter(111);

    expect(client(UAT)).toBeUndefined();
    const after = client(BETA)!;
    expect(after.app_name).toBe('Tripline Mobile Beta');
    expect(JSON.parse(after.redirect_uris)).toEqual([BETA_CB, OPERATOR_CB]);
    expect([after.client_type, after.allowed_scopes, after.status, after.first_party]).toEqual([
      before.client_type, before.allowed_scopes, before.status, before.first_party,
    ]);
  });

  it('舊 UAT client 的同意與 token 一併清除；其他 client 不受影響', () => {
    seedBefore();
    d1.applyMigrationsAfter(111);
    expect(models()).toEqual([`tripline-mobile:${tokenId('prod-tok')}`]);
  });

  it('冪等：再套一次不改動', () => {
    seedBefore();
    d1.applyMigrationsAfter(111);
    const once = client(BETA);
    d1.raw.exec(fs.readFileSync(FILE, 'utf8'));
    expect(client(BETA)).toEqual(once);
    expect(client(UAT)).toBeUndefined();
  });

  it('redirect_uris 格式壞掉時只改名、不動 redirect_uris（比照 0103–0105）', () => {
    d1 = createD1({ through: 111 });
    d1.raw.prepare("UPDATE client_apps SET redirect_uris = 'not-json' WHERE client_id = ?").run(UAT);
    d1.applyMigrationsAfter(111);
    expect(client(BETA)?.redirect_uris).toBe('not-json');
  });

  it('全新資料庫套完全部 migration：只有 beta、沒有 uat', () => {
    d1 = createD1({ through: Infinity });
    expect(client(UAT)).toBeUndefined();
    expect(JSON.parse(client(BETA)!.redirect_uris)).toEqual([BETA_CB]);
  });
});
