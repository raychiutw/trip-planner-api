/// <reference types="node" />
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import type { Env } from '../src/env';

const root = path.resolve(__dirname, '..');
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');
const pkg = JSON.parse(read('package.json'));

describe('版號一致', () => {
  it('package-lock.json 與 package.json 相同，格式是 x.y.z', () => {
    const lock = JSON.parse(read('package-lock.json'));
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(lock.version).toBe(pkg.version);
    expect(lock.packages[''].version).toBe(pkg.version);
  });

  it('CHANGELOG.md 有這個版本的說明', () => {
    expect(execFileSync('sh', ['scripts/changelog-section.sh', pkg.version], { cwd: root, encoding: 'utf8' }).trim()).not.toBe('');
  });
});

describe('執行中的 api 看得到版號', () => {
  const statement = { bind: () => statement, first: async () => ({ ok: 1 }) };
  const env = { DB: { prepare: () => statement } } as unknown as Env;
  const health = async (extra: Partial<Env> = {}) => (await app.request('/api/health', {}, { ...env, ...extra })).json() as Promise<Record<string, unknown>>;

  it('/api/health 的 version 等於 package.json', async () => {
    expect((await health()).version).toBe(pkg.version);
  });

  it('D1 故障時仍回報 version', async () => {
    const broken = { prepare: () => { throw new Error('D1'); } } as unknown as D1Database;
    const body = await health({ DB: broken });
    expect(body.status).toBe('unhealthy');
    expect(body.version).toBe(pkg.version);
  });

  it('部署時有帶 GIT_SHA 才回報 sha', async () => {
    expect(await health()).not.toHaveProperty('sha');
    expect((await health({ GIT_SHA: 'abc123' })).sha).toBe('abc123');
  });

  it('/openapi.json 的 info.version 等於 package.json', async () => {
    const spec = (await (await app.request('/openapi.json', {}, env)).json()) as { info: { version: string } };
    expect(spec.info.version).toBe(pkg.version);
  });

  it('stage 部署會帶 GIT_SHA', () => {
    expect(read('.github/workflows/deploy.yml')).toMatch(/wrangler deploy --var "GIT_SHA:\$GITHUB_SHA"/);
  });
});

describe('release-tag.sh', () => {
  let dir: string;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  const run = () => execFileSync('sh', ['scripts/release-tag.sh'], {
    cwd: dir, encoding: 'utf8', stdio: 'pipe',
    env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}`, GITHUB_SHA: 'deadbeef' },
  });
  const calls = () => (fs.existsSync(`${dir}/calls`) ? fs.readFileSync(`${dir}/calls`, 'utf8') : '');

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-tag-'));
    fs.mkdirSync(`${dir}/scripts`);
    fs.mkdirSync(`${dir}/bin`);
    for (const f of ['release-tag.sh', 'changelog-section.sh']) fs.copyFileSync(path.join(root, 'scripts', f), `${dir}/scripts/${f}`);
    fs.writeFileSync(`${dir}/bin/gh`, `#!/bin/sh\nprintf '%s\\n' "$@" >> "${dir}/calls"\n`, { mode: 0o755 });
    fs.writeFileSync(`${dir}/package.json`, '{"version":"1.2.3"}');
    fs.writeFileSync(`${dir}/CHANGELOG.md`, '# Changelog\n\n## [1.2.3] - 2026-12-23\n\n- 新內容\n\n## [1.2.2] - 2026-12-22\n\n- 舊內容\n');
    git('init', '-q');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'x');
    git('init', '-q', '--bare', 'remote.git');
    git('remote', 'add', 'origin', `${dir}/remote.git`);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('tag 不存在：以觸發的 commit 建 Release，說明只取這一版', () => {
    run();
    expect(calls()).toContain('v1.2.3');
    expect(calls()).toContain('--target\ndeadbeef');
    expect(calls()).toContain('- 新內容');
    expect(calls()).not.toContain('- 舊內容');
  });

  it('tag 已存在：不重複建立', () => {
    git('tag', 'v1.2.3');
    git('push', '-q', 'origin', 'v1.2.3');
    run();
    expect(calls()).toBe('');
  });

  it('CHANGELOG 缺這一版：失敗，不建立', () => {
    fs.writeFileSync(`${dir}/CHANGELOG.md`, '# Changelog\n\n## [1.2.2]\n\n- 舊內容\n');
    expect(run).toThrow();
    expect(calls()).toBe('');
  });

  it('查不到遠端：失敗，不當成 tag 不存在', () => {
    git('remote', 'set-url', 'origin', `${dir}/missing.git`);
    expect(run).toThrow();
    expect(calls()).toBe('');
  });
});
