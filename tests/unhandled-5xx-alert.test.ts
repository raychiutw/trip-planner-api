import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createApp } from '../src/app';
import type { Env } from '../src/env';
import { createD1 } from './support/d1';

let d1: ReturnType<typeof createD1>;
let env: Env;
let tg: ReturnType<typeof vi.fn>;
const app = createApp();
const MIN = 60_000;

beforeEach(() => {
  d1 = createD1();
  const flaky = {
    ...d1.db,
    prepare: (sql: string) => {
      if (/FROM trips\b/.test(sql)) throw new Error('boom');
      return d1.db.prepare(sql);
    },
  } as unknown as D1Database;
  env = { DB: flaky, ALLOWED_ORIGINS: '', TELEGRAM_BOT_TOKEN: 'bot', TELEGRAM_CHAT_ID: '-1' } as Env;
  tg = vi.fn(async () => new Response('{}', { status: 200 }));
  vi.stubGlobal('fetch', tg);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));
});
afterEach(() => { d1.close(); vi.unstubAllGlobals(); vi.useRealTimers(); });

const hit = async (path: string) => {
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException: () => {}, props: {} };
  const res = await app.request(path, {}, env, ctx as unknown as ExecutionContext);
  await Promise.all(pending);
  return res;
};
const alerts = () => tg.mock.calls.map((c) => JSON.parse((c[1] as RequestInit).body as string).text as string);

describe('未處理 5xx 的 Telegram 告警節流', () => {
  it('同一類錯誤連續發生，只送一則', async () => {
    for (let i = 0; i < 5; i++) expect((await hit('/api/trips')).status).toBe(500);
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]).toContain('GET /api/trips');
  });

  it('過了節流時間再發生，送下一則並附上這段期間的次數', async () => {
    for (let i = 0; i < 4; i++) await hit('/api/trips');
    vi.setSystemTime(Date.now() + 11 * MIN);
    await hit('/api/trips');
    expect(alerts()).toHaveLength(2);
    expect(alerts()[0]).toContain('次數：1');
    expect(alerts()[1]).toContain('次數：4');
  });

  it('不同路由各自節流；同一路由不同 id 算同一類', async () => {
    await hit('/api/trips');
    await hit('/api/trips/t1/days');
    await hit('/api/trips/t2/days');
    expect(alerts()).toHaveLength(2);
    expect(alerts()[1]).toContain('GET /api/trips/:id/days');
  });

  it('節流期間內不送，期滿前一刻仍不送', async () => {
    await hit('/api/trips');
    vi.setSystemTime(Date.now() + 9 * MIN);
    await hit('/api/trips');
    expect(alerts()).toHaveLength(1);
  });
});
