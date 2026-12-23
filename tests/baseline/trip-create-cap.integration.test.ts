/**
 * 新建行程（POST /api/trips）的行程數上限與限流（#119）。
 *
 * 與匯入、從分享連結複製一致：建立前檢查行程數上限（超過回 DATA_VALIDATION「行程數已達上限」），
 * 並比照 clone 做 per-IP 預檢＋per-user 限流（超過回 429 SYS_RATE_LIMIT＋Retry-After）。
 * 經公開 MCP（createTrip）呼叫時，per-IP bucket 改以憑證為單位（credentialBucketIp）。
 *
 * 走 HTTP 邊界：第一方以 bearer（as:）、委派憑證以官方 MCP client 連 `/mcp`。
 * 共用 D1：email／trip 一律用 `c119-` 前綴、專屬 CF-Connecting-IP，結束時只清自己的資料。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createTestDb, disposeMiniflare } from './setup';
import { mockEnv, seedUser, userIdFor } from './helpers';
import { sessionFor } from './account-session-helper';
import { createApi, type Api } from './http';
import { cleanupTrips } from './cleanup-trips';

const TEST_IP = '198.51.100.119';
const ipHeaders = { 'CF-Connecting-IP': TEST_IP };
const body = { name: 'c119 新行程', startDate: '2027-05-01', endDate: '2027-05-01' };
const emails: string[] = [];
const email = (tag: string) => { const e = `c119-${tag}@test.com`; emails.push(e); return e; };

let db: D1Database;
let api: Api;

const tripCount = async (who: string) =>
  (await db.prepare('SELECT COUNT(*) AS n FROM trips WHERE owner_user_id = ?').bind(userIdFor(who)).first<{ n: number }>())!.n;

async function fillToCap(who: string) {
  for (let start = 0; start < 1000; start += 50) {
    await db.batch(Array.from({ length: 50 }, (_, i) => db.prepare('INSERT INTO trips (id, name, owner_user_id) VALUES (?, ?, ?)')
      .bind(`c119-cap-${who}-${start + i}`, `Cap ${start + i}`, userIdFor(who))));
  }
}

async function lockBucket(key: string) {
  const now = Date.now();
  await db.prepare('INSERT OR REPLACE INTO rate_limit_buckets (bucket_key, count, window_start, locked_until) VALUES (?, 999, ?, ?)')
    .bind(key, now, now + 60 * 60 * 1000).run();
}

const create = (who: string, headers: Record<string, string> = ipHeaders) =>
  api.request('POST', '/api/trips', { as: who, json: body, headers });

beforeAll(async () => {
  db = await createTestDb();
  api = createApi({ env: mockEnv(db, { SESSION_SECRET: 'test-secret-32-chars-long-enough' }) });
}, 30000);

afterAll(async () => {
  const owned = await db.prepare(`SELECT t.id FROM trips t JOIN users u ON u.id = t.owner_user_id WHERE u.email LIKE 'c119-%'`).all<{ id: string }>();
  await cleanupTrips(db, owned.results.map((r) => r.id));
  await db.prepare(`DELETE FROM rate_limit_buckets WHERE bucket_key LIKE 'trip-create:%'`).run();
  await disposeMiniflare();
});

describe('POST /api/trips — 第一方 session', () => {
  it('行程數達上限 → 400 DATA_VALIDATION「行程數已達上限」，不建立行程', async () => {
    const who = email('cap');
    await seedUser(db, who);
    await fillToCap(who);
    const res = await create(who);
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ error: { code: 'DATA_VALIDATION', detail: expect.stringContaining('行程數已達上限') } });
    expect(await tripCount(who)).toBe(1000);
  });

  it('同一帳號建立次數達每小時上限 → 429 SYS_RATE_LIMIT＋Retry-After，不建立行程', async () => {
    const who = email('user-limit');
    await seedUser(db, who);
    let last: Response | undefined;
    let created = 0;
    for (let i = 0; i < 40; i++) {
      last = await create(who, { 'CF-Connecting-IP': `198.51.100.${(i % 200) + 1}` });
      if (last.status !== 201) break;
      created++;
    }
    expect(created).toBe(30);
    expect(last!.status).toBe(429);
    expect(Number(last!.headers.get('Retry-After'))).toBeGreaterThan(0);
    await expect(last!.json()).resolves.toMatchObject({ error: { code: 'SYS_RATE_LIMIT' } });
    expect(await tripCount(who)).toBe(30);
  });

  it('同一 IP 的建立次數達上限 → 429（per-IP 預檢），換帳號也擋', async () => {
    const blockedIp = '198.51.100.219';
    await lockBucket(`trip-create:ip:${blockedIp}`);
    const who = email('ip-limit');
    await seedUser(db, who);
    const res = await create(who, { 'CF-Connecting-IP': blockedIp });
    expect(res.status).toBe(429);
    expect(await tripCount(who)).toBe(0);
    // 其他 IP 不受影響
    expect((await create(who)).status).toBe(201);
  });
});

describe('createTrip（公開 MCP，委派憑證）', () => {
  async function tokenFor(who: string): Promise<{ token: string; id: string }> {
    const bearer = (await sessionFor(db, who, userIdFor(who))).bearer;
    const res = await api.request('POST', '/api/account/access-tokens', { bearer, json: { name: 'tool', expiresInDays: 30, scopes: ['trips:write'] } });
    expect(res.status).toBe(201);
    const json = await res.json() as { token: string; accessToken: { id: string } };
    return { token: json.token, id: json.accessToken.id };
  }
  async function connect(token: string): Promise<Client> {
    const client = new Client({ name: 'test-tool', version: '1.0.0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
    await client.connect(new StreamableHTTPClientTransport(new URL('https://test.com/mcp'), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
      fetch: (input, init) => api.fetch(new Request(input, init)),
    }));
    return client;
  }
  type ToolResult = Awaited<ReturnType<Client['callTool']>>;
  const text = (r: ToolResult) => (r.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? '').join('');

  it('per-IP 限流以憑證為單位：一張憑證被鎖不影響同帳號的另一張', async () => {
    const who = email('mcp-cred');
    await seedUser(db, who);
    const a = await tokenFor(who);
    const b = await tokenFor(who);
    await lockBucket(`trip-create:ip:cred:${a.id}`);

    const clientA = await connect(a.token);
    const ra = await clientA.callTool({ name: 'createTrip', arguments: body });
    expect(ra.isError).toBe(true);
    expect(text(ra)).toContain('SYS_RATE_LIMIT');
    await clientA.close();

    const clientB = await connect(b.token);
    const rb = await clientB.callTool({ name: 'createTrip', arguments: body });
    expect(rb.isError, text(rb)).toBeFalsy();
    await clientB.close();
    expect(await tripCount(who)).toBe(1);
  });

  it('per-user 限流與第一方共用：帳號被鎖時委派憑證也不能建立', async () => {
    const who = email('mcp-user');
    await seedUser(db, who);
    await lockBucket(`trip-create:user:${userIdFor(who)}`);
    const client = await connect((await tokenFor(who)).token);
    const r = await client.callTool({ name: 'createTrip', arguments: body });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('SYS_RATE_LIMIT');
    await client.close();
    expect(await tripCount(who)).toBe(0);
  });

  it('行程數達上限 → 工具錯誤帶 DATA_VALIDATION 與「行程數已達上限」', async () => {
    const who = email('mcp-cap');
    await seedUser(db, who);
    await fillToCap(who);
    const client = await connect((await tokenFor(who)).token);
    const r = await client.callTool({ name: 'createTrip', arguments: body });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('DATA_VALIDATION');
    expect(text(r)).toContain('行程數已達上限');
    await client.close();
    expect(await tripCount(who)).toBe(1000);
  });
});
