/// <reference types="node" />
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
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

  it('部署時有帶 APP_VERSION 就回報它（stage 的 beta 版號）', async () => {
    expect((await health({ APP_VERSION: '9.9.9' })).version).toBe('9.9.9');
    expect((await health({ APP_VERSION: '' })).version).toBe(pkg.version);
  });
});
