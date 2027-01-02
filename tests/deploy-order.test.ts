/// <reference types="node" />
/**
 * 部署設定的文字守衛：憑證不寫死、PR 會跑 migration 閘門、wrangler.toml 的環境對應。
 * 觸發條件、job 順序、concurrency 與 environment 由 scripts/check-*-workflow.sh 在 YAML 語法樹上守
 * （mutation 在 scripts/tests/），由 CI 的必要檢查 release-guards 執行，這裡不重複。
 * 部署順序、stage 不碰 production、API token 只引用兩次這三項看似重複，但語法樹守門擋不住某些寫法
 * （migration 前多一次部署、--env production 放在 env、token 換個變數名稱），所以保留。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(__dirname, '..');
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');
const staging = read('.github/workflows/deploy-staging.yml');
const production = read('.github/workflows/deploy-production.yml');
const gateWorkflow = read('.github/workflows/migrations.yml');

/** 回傳字串在文字中的位置；找不到就讓測試失敗並指出缺哪個。 */
function at(text: string, needle: RegExp | string, label: string): number {
  const i = typeof needle === 'string' ? text.indexOf(needle) : text.search(needle);
  expect(i, `${label} 缺 ${String(needle)}`).toBeGreaterThanOrEqual(0);
  return i;
}

describe('deploy-staging.yml', () => {
  it('migration 閘門 → 測試 → 套用 migration → 部署，依序出現', () => {
    const gate = at(staging, 'node scripts/migration-gate.ts', 'staging');
    const test = at(staging, 'npm test', 'staging');
    const migrate = at(staging, 'wrangler d1 migrations apply', 'staging');
    const ship = at(staging, /wrangler deploy\b/, 'staging');
    expect(gate).toBeLessThan(test);
    expect(test).toBeLessThan(migrate);
    expect(migrate).toBeLessThan(ship);
  });

  it('套用 migration 針對遠端 stage 資料庫（頂層，不帶 --env）', () => {
    expect(staging).toMatch(/wrangler d1 migrations apply DB --remote/);
    expect(staging).not.toMatch(/--env production/);
  });

  it('Cloudflare 憑證只來自 secrets，不寫死在檔案裡', () => {
    expect(staging).toMatch(/CLOUDFLARE_API_TOKEN:\s*\$\{\{\s*secrets\.CLOUDFLARE_API_TOKEN\s*\}\}/);
    expect(staging).not.toMatch(/^\s+CLOUDFLARE_API_TOKEN:\s*(?!\$\{\{)\S+/m);
  });
});

describe('deploy-production.yml', () => {
  it('機密與部署權限只在 production environment 的 job 裡', () => {
    expect(production.match(/environment: production/g)?.length).toBe(2);
    expect(production.match(/secrets\.CLOUDFLARE_API_TOKEN/g)?.length).toBe(2);
  });
});

describe('migrations.yml（每個 PR 都跑閘門）', () => {
  it('PR 與 master 的 push 都會跑 migration 閘門', () => {
    expect(gateWorkflow).toMatch(/pull_request:/);
    expect(gateWorkflow).toMatch(/branches:\s*\[master\]/);
    expect(gateWorkflow).toMatch(/node scripts\/migration-gate\.ts/);
  });
});

describe('wrangler.toml', () => {
  it('明示 migrations 目錄，與閘門檢查的是同一個', () => {
    expect(read('wrangler.toml')).toMatch(/migrations_dir\s*=\s*"migrations"/);
  });

  it('頂層是 stage（preview）、production 環境是 production（preflight 也守，這裡是文字層的第二道）', () => {
    const t = read('wrangler.toml');
    expect(t).toMatch(/\[vars\]\nENVIRONMENT = "preview"/);
    expect(t).toMatch(/\[env\.production\.vars\]\nENVIRONMENT = "production"/);
  });
});
