/// <reference types="node" />
/**
 * 部署順序守衛：migration 閘門先過、migration 先於程式碼套用、stage 只由 master 合併觸發、
 * production 只能手動觸發。只讀 workflow 與 wrangler.toml 的文字，驗「順序與條件」；
 * 真正套用 migration 需要 Cloudflare 憑證，不在這裡跑。
 * 結構性的完整守門（job 順序、重試範圍、mutation）在 scripts/check-*-workflow.sh 與 scripts/tests/，由 CI 的 release-guards 跑。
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
  it('舊的 deploy.yml 已改名，不能並存（兩支會對同一個 stage 重複部署）', () => {
    expect(fs.existsSync(path.join(root, '.github/workflows/deploy.yml'))).toBe(false);
  });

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

  it('預設停用：要把 repo variable DEPLOY_ENABLED 設為 true 才會部署', () => {
    expect(staging).toMatch(/if:\s*\$\{\{\s*vars\.DEPLOY_ENABLED == 'true'\s*\}\}/);
  });

  it('只有 master 的 push 會部署（PR 與手動都不會），且只改文件的合併不部署', () => {
    expect(staging).toMatch(/branches:\s*\[master\]/);
    expect(staging).not.toMatch(/workflow_dispatch:/);
    expect(staging).not.toMatch(/pull_request/);
    expect(staging).toMatch(/paths-ignore:\n\s+- '\*\*\/\*\.md'\n\s+- 'docs\/\*\*'/);
  });

  it('stage 自己一組 concurrency（不與 production 共用），且不取消進行中的部署', () => {
    expect(staging).toMatch(/group:\s*deploy-staging\n/);
    expect(staging).toMatch(/cancel-in-progress:\s*false/);
  });

  it('Cloudflare 憑證只來自 secrets，不寫死在檔案裡', () => {
    expect(staging).toMatch(/CLOUDFLARE_API_TOKEN:\s*\$\{\{\s*secrets\.CLOUDFLARE_API_TOKEN\s*\}\}/);
    expect(staging).not.toMatch(/^\s+CLOUDFLARE_API_TOKEN:\s*(?!\$\{\{)\S+/m);
  });
});

describe('deploy-production.yml', () => {
  it('非 master 的 dispatch 在第一個 job 明確失敗（不是整個 run 被略過而綠燈）', () => {
    const preflight = production.slice(production.indexOf('  preflight:'), production.indexOf('  check:'));
    expect(preflight).not.toMatch(/^ {4}if:/m);
    expect(preflight).toMatch(/GITHUB_REF" != "refs\/heads\/master"/);
    expect(preflight).toMatch(/exit 1/);
  });

  it('只能手動觸發（沒有 push／pull_request／schedule）', () => {
    expect(production).toMatch(/^on:\n {2}workflow_dispatch:\n/m);
    expect(production).not.toMatch(/^ {2}(push|pull_request|schedule|workflow_run):/m);
  });

  it('migration 先於部署：migrate job 在 deploy job 之前，且 deploy 要等 migrate', () => {
    expect(at(production, /^ {2}migrate:/m, 'production')).toBeLessThan(at(production, /^ {2}deploy:/m, 'production'));
    expect(production).toMatch(/^ {2}deploy:[\s\S]*?needs: \[migrate\]/m);
  });

  it('migration 與部署都打 production（--env production）', () => {
    expect(production).toMatch(/wrangler d1 migrations apply DB --env production --remote/);
    expect(production).toMatch(/wrangler deploy --env production/);
  });

  it('機密與部署權限只在 production environment 的 job 裡', () => {
    expect(production.match(/environment: production/g)?.length).toBe(2);
    expect(production.match(/secrets\.CLOUDFLARE_API_TOKEN/g)?.length).toBe(2);
  });

  it('production 自己一組 concurrency（不與 stage 共用），且不取消進行中的部署', () => {
    expect(production).toMatch(/group:\s*deploy-production\n/);
    expect(production).toMatch(/cancel-in-progress:\s*false/);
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
