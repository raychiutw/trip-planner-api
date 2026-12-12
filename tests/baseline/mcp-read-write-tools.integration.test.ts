/**
 * 公開 MCP 的讀取與寫入工具（#109、ADR-0014）。
 *
 * 走 HTTP 邊界：存取權杖 → 官方 MCP client 連 `/mcp` → 呼叫工具。工具以委派憑證轉呼叫既有 REST handler，
 * 這裡鎖住：存取範圍把關、成員角色交集、audit_log.changedBy＝pat:<id>、每憑證限流、api_logs、
 * companion header 不外傳、受管制入口的 AI 資料同意。
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createTestDb, disposeMiniflare } from './setup';
import { getDayId, mockEnv, seedEntry, seedPoi, seedTrip, userIdFor } from './helpers';
import { sessionFor } from './account-session-helper';
import { createApi, type Api } from './http';

const OWNER = 'mcp-rw-owner@test.com';
const VIEWER = 'mcp-rw-viewer@test.com';
const STRANGER = 'mcp-rw-stranger@test.com';
const TRIP = 'mcp-rw-trip';
const TRIP_SHARED = 'mcp-rw-shared'; // VIEWER 在這裡是 viewer
const TRIP_FOREIGN = 'mcp-rw-foreign'; // OWNER 不是成員

let db: D1Database;
let api: Api;
let ownerSession: string;

beforeAll(async () => {
  db = await createTestDb();
  api = createApi({ env: mockEnv(db) });
  await seedTrip(db, { id: TRIP, owner: OWNER, published: 0 });
  await seedTrip(db, { id: TRIP_SHARED, owner: OWNER, published: 0 });
  await seedTrip(db, { id: TRIP_FOREIGN, owner: STRANGER, published: 0 });
  await db.prepare('INSERT OR IGNORE INTO users (id, email, display_name) VALUES (?, ?, ?)').bind(userIdFor(VIEWER), VIEWER, 'viewer').run();
  await db.prepare("INSERT OR IGNORE INTO trip_permissions (user_id, trip_id, role) VALUES (?, ?, 'viewer')").bind(userIdFor(VIEWER), TRIP_SHARED).run();
  ownerSession = (await sessionFor(db, OWNER, userIdFor(OWNER))).bearer;
});

beforeEach(async () => {
  await db.prepare('DELETE FROM access_tokens').run();
  await db.prepare("DELETE FROM rate_limit_buckets WHERE bucket_key LIKE 'mcp-%'").run();
});

afterAll(async () => {
  await disposeMiniflare();
});

async function createToken(body: Record<string, unknown>, bearer = ownerSession): Promise<{ token: string; id: string }> {
  const res = await api.request('POST', '/api/account/access-tokens', { bearer, json: { name: 'tool', expiresInDays: 30, ...body } });
  expect(res.status).toBe(201);
  const json = await res.json() as { token: string; accessToken: { id: string } };
  return { token: json.token, id: json.accessToken.id };
}

async function connect(token: string, headers: Record<string, string> = {}): Promise<Client> {
  const client = new Client({ name: 'test-tool', version: '1.0.0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
  const transport = new StreamableHTTPClientTransport(new URL('https://test.com/mcp'), {
    requestInit: { headers: { Authorization: `Bearer ${token}`, ...headers } },
    fetch: (input, init) => api.fetch(new Request(input, init)),
  });
  await client.connect(transport);
  return client;
}

type ToolResult = Awaited<ReturnType<Client['callTool']>>;
const text = (r: ToolResult) => (r.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? '').join('');
const data = <T = Record<string, unknown>>(r: ToolResult) => r.structuredContent as T;

const READ = { scopes: ['trips:read'] };
const WRITE = { scopes: ['trips:write'] };

describe('讀取工具', () => {
  it('getTrip、listDays、getDay 讀到自己行程的內容', async () => {
    const client = await connect((await createToken(READ)).token);
    const trip = await client.callTool({ name: 'getTrip', arguments: { tripId: TRIP } });
    expect(trip.isError, text(trip)).toBeFalsy();
    expect(data(trip)).toMatchObject({ id: TRIP });

    const days = await client.callTool({ name: 'listDays', arguments: { tripId: TRIP } });
    expect(days.isError, text(days)).toBeFalsy();
    expect(data<{ items: unknown[] }>(days).items).toHaveLength(3);

    const day = await client.callTool({ name: 'getDay', arguments: { tripId: TRIP, dayNum: 1 } });
    expect(day.isError, text(day)).toBeFalsy();
    expect(data(day)).toMatchObject({ dayNum: 1 });
    await client.close();
  });

  it('不是成員的行程 → 工具回錯誤（沿用 handler 的權限檢查）', async () => {
    const client = await connect((await createToken(READ)).token);
    const r = await client.callTool({ name: 'getTrip', arguments: { tripId: TRIP_FOREIGN } });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('PERM_DENIED');
    await client.close();
  });

  it('行程範圍外的行程 → 工具回錯誤', async () => {
    const client = await connect((await createToken({ ...READ, tripRange: { kind: 'selected', tripIds: [TRIP_SHARED] } })).token);
    const r = await client.callTool({ name: 'getDay', arguments: { tripId: TRIP, dayNum: 1 } });
    expect(r.isError).toBe(true);
    await client.close();
  });

  it('沒有 trips:read → 讀取工具回錯誤', async () => {
    const client = await connect((await createToken({ scopes: ['favorites:read'] })).token);
    for (const [name, args] of [['getTrip', { tripId: TRIP }], ['poiSearch', { q: '美麗海水族館' }]] as const) {
      const r = await client.callTool({ name, arguments: args });
      expect(r.isError, name).toBe(true);
      expect(text(r), name).toContain('trips:read');
    }
    await client.close();
  });
});

describe('寫入工具', () => {
  it('trips:read 的存取權杖呼叫寫入工具 → 工具回錯誤，不寫入', async () => {
    const client = await connect((await createToken(READ)).token);
    const r = await client.callTool({ name: 'addEntry', arguments: { tripId: TRIP, dayNum: 2, name: '不該寫入' } });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('trips:write');
    const n = await db.prepare("SELECT COUNT(*) AS n FROM pois WHERE name = '不該寫入'").first<{ n: number }>();
    expect(n!.n).toBe(0);
    await client.close();
  });

  it('addEntry 寫入成功，audit_log.changedBy 標成 pat:<id>', async () => {
    const { token, id } = await createToken(WRITE);
    const client = await connect(token);
    const r = await client.callTool({ name: 'addEntry', arguments: { tripId: TRIP, dayNum: 2, name: '首里城', start_time: '10:00', end_time: '11:00' } });
    expect(r.isError, text(r)).toBeFalsy();
    const entryId = data<{ id: number }>(r).id;
    expect(entryId).toBeGreaterThan(0);
    const audit = await db.prepare("SELECT changed_by FROM audit_log WHERE trip_id = ? AND table_name = 'trip_entries' ORDER BY id DESC LIMIT 1").bind(TRIP).first<{ changed_by: string }>();
    expect(audit!.changed_by).toBe(`pat:${id}`);
    await client.close();
  });

  it('patchEntry 修改行程項目，audit_log.changedBy 標成 pat:<id>', async () => {
    const { token, id } = await createToken(WRITE);
    const entryId = await seedEntry(db, await getDayId(db, TRIP, 3));
    const client = await connect(token);
    const r = await client.callTool({ name: 'patchEntry', arguments: { tripId: TRIP, entryId, description: '改過的說明' } });
    expect(r.isError, text(r)).toBeFalsy();
    const row = await db.prepare('SELECT description FROM trip_entries WHERE id = ?').bind(entryId).first<{ description: string }>();
    expect(row!.description).toBe('改過的說明');
    const audit = await db.prepare("SELECT changed_by FROM audit_log WHERE record_id = ? AND table_name = 'trip_entries' AND action = 'update' ORDER BY id DESC LIMIT 1").bind(entryId).first<{ changed_by: string }>();
    expect(audit!.changed_by).toBe(`pat:${id}`);
    await client.close();
  });

  it('viewer 角色的行程：即使有 trips:write 也不能寫（存取範圍與成員角色取交集）', async () => {
    const viewerSession = (await sessionFor(db, VIEWER, userIdFor(VIEWER))).bearer;
    const { token } = await createToken(WRITE, viewerSession);
    const client = await connect(token);
    const r = await client.callTool({ name: 'addEntry', arguments: { tripId: TRIP_SHARED, dayNum: 1, name: 'viewer 不能寫' } });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('PERM_DENIED');
    await client.close();
  });

  it('多 POI 工具：addAlternate → swapMaster → reorderAlternates 都可用', async () => {
    const { token } = await createToken(WRITE);
    const master = await seedPoi(db, { name: '正選' });
    const entryId = await seedEntry(db, await getDayId(db, TRIP, 1), { poiId: master });
    const altA = await seedPoi(db, { name: '備選A' });
    const altB = await seedPoi(db, { name: '備選B' });
    const client = await connect(token);
    for (const poiId of [altA, altB]) {
      const r = await client.callTool({ name: 'addAlternate', arguments: { tripId: TRIP, entryId, poiId } });
      expect(r.isError, text(r)).toBeFalsy();
    }
    const swap = await client.callTool({ name: 'swapMaster', arguments: { tripId: TRIP, entryId, poiId: altA } });
    expect(swap.isError, text(swap)).toBeFalsy();
    expect(data(swap)).toMatchObject({ masterPoiId: altA, oldMasterPoiId: master });
    const reorder = await client.callTool({ name: 'reorderAlternates', arguments: { tripId: TRIP, entryId, order: [altB, master] } });
    expect(reorder.isError, text(reorder)).toBeFalsy();
    await client.close();
  });

  it('patchPoi：POI 必須屬於該行程', async () => {
    const { token, id } = await createToken(WRITE);
    const mine = await seedPoi(db, { name: '我的 POI' });
    await seedEntry(db, await getDayId(db, TRIP, 1), { poiId: mine });
    const foreign = await seedPoi(db, { name: '別人的 POI' });
    await seedEntry(db, await getDayId(db, TRIP_FOREIGN, 1), { poiId: foreign });
    const client = await connect(token);
    const ok = await client.callTool({ name: 'patchPoi', arguments: { tripId: TRIP, poiId: mine, fields: { description: 'ok' } } });
    expect(ok.isError, text(ok)).toBeFalsy();
    const audit = await db.prepare("SELECT changed_by FROM audit_log WHERE record_id = ? AND table_name = 'pois' ORDER BY id DESC LIMIT 1").bind(mine).first<{ changed_by: string }>();
    expect(audit!.changed_by).toBe(`pat:${id}`);
    const denied = await client.callTool({ name: 'patchPoi', arguments: { tripId: TRIP, poiId: foreign, fields: { description: 'x' } } });
    expect(denied.isError).toBe(true);
    await client.close();
  });

  it('工具清單含讀寫工具；刪除與移除類工具都需要 trips:delete／trips:manage／favorites:write（#110）', async () => {
    const client = await connect((await createToken(WRITE)).token);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['listMyTrips', 'getTrip', 'getDay', 'poiSearch', 'addEntry', 'patchEntry', 'createRequest', 'runHealthCheck', 'generateNotes']));
    // trips:write 的權杖看得到刪除類工具，但呼叫會被存取範圍擋下
    const r = await client.callTool({ name: 'deleteTrip', arguments: { tripId: TRIP } });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('trips:delete');
    await client.close();
  });
});

describe('受管制入口：AI 資料同意（ADR-0012）', () => {
  async function withdrawOwnerConsent(): Promise<void> {
    await db.prepare("INSERT INTO ai_data_consent_events (user_id, version, event) SELECT user_id, version, 'withdrawn' FROM ai_data_consent_events WHERE user_id = ? ORDER BY id DESC LIMIT 1").bind(userIdFor(OWNER)).run();
  }
  async function restoreOwnerConsent(): Promise<void> {
    await db.prepare("INSERT INTO ai_data_consent_events (user_id, version, event) SELECT user_id, version, 'accepted' FROM ai_data_consent_events WHERE user_id = ? ORDER BY id DESC LIMIT 1").bind(userIdFor(OWNER)).run();
  }

  it('擁有者未同意：createRequest、runHealthCheck、generateNotes 都被擋，且不建立 request', async () => {
    const { token } = await createToken(WRITE);
    await seedEntry(db, await getDayId(db, TRIP, 1));
    await withdrawOwnerConsent();
    try {
      const client = await connect(token);
      const before = (await db.prepare('SELECT COUNT(*) AS n FROM trip_requests WHERE trip_id = ?').bind(TRIP).first<{ n: number }>())!.n;
      for (const [name, args] of [
        ['createRequest', { tripId: TRIP, message: '幫我排第二天' }],
        ['runHealthCheck', { tripId: TRIP }],
        ['generateNotes', { tripId: TRIP, type: 'tips' }],
      ] as const) {
        const r = await client.callTool({ name, arguments: args });
        expect(r.isError, name).toBe(true);
        expect(text(r), name).toContain('AI_CONSENT_REQUIRED');
      }
      const after = (await db.prepare('SELECT COUNT(*) AS n FROM trip_requests WHERE trip_id = ?').bind(TRIP).first<{ n: number }>())!.n;
      expect(after).toBe(before);
      await client.close();
    } finally {
      await restoreOwnerConsent();
    }
  });

  it('擁有者已同意：createRequest 建立 request，audit_log.changedBy 標成 pat:<id>', async () => {
    const { token, id } = await createToken(WRITE);
    const client = await connect(token);
    const r = await client.callTool({ name: 'createRequest', arguments: { tripId: TRIP, message: 'MCP 送出的請求' } });
    expect(r.isError, text(r)).toBeFalsy();
    const reqId = data<{ id: number }>(r).id;
    const audit = await db.prepare("SELECT changed_by FROM audit_log WHERE record_id = ? AND table_name = 'trip_requests'").bind(reqId).first<{ changed_by: string }>();
    expect(audit!.changed_by).toBe(`pat:${id}`);
    await client.close();
  });
});

describe('companion header 不外傳', () => {
  it('外部帶 X-Request-Scope: companion 呼叫白名單外的工具（getTrip、createRequest）仍照一般權限處理，不被當成 companion', async () => {
    const client = await connect((await createToken(WRITE)).token, { 'X-Request-Scope': 'companion' });
    const r = await client.callTool({ name: 'getTrip', arguments: { tripId: TRIP } });
    expect(r.isError, text(r)).toBeFalsy();
    const c = await client.callTool({ name: 'createRequest', arguments: { tripId: TRIP, message: '帶 companion header 的請求' } });
    expect(c.isError, text(c)).toBeFalsy();
    await client.close();
    // api_logs 的來源標成委派憑證，不是外部宣稱的 companion
    const { results } = await db.prepare("SELECT DISTINCT source FROM api_logs WHERE path = '/mcp'").all<{ source: string }>();
    expect(results.map((x) => x.source)).not.toContain('companion');
  });
});

/** 一個 2025 年版 stateless 的 tools/call（不經 client，方便數次數）。 */
function rawCall(token: string, id: number, method = 'tools/call'): Request {
  const params = method === 'tools/call'
    ? { name: 'listMyTrips', arguments: {} }
    : method === 'initialize'
      ? { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } }
      : {};
  return new Request('https://test.com/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
}

describe('限流：每張憑證每分鐘 60 次 tool call', () => {
  it('第 61 次 tool call → 429＋Retry-After；ping、initialize 不計', async () => {
    const { token } = await createToken(READ);
    for (let i = 0; i < 5; i++) {
      expect((await api.fetch(rawCall(token, 1000 + i, 'ping'))).status).toBe(200);
      expect((await api.fetch(rawCall(token, 2000 + i, 'initialize'))).status).toBe(200);
    }
    for (let i = 0; i < 60; i++) {
      const res = await api.fetch(rawCall(token, i));
      expect(res.status, `call ${i + 1}`).toBe(200);
    }
    const over = await api.fetch(rawCall(token, 61));
    expect(over.status).toBe(429);
    expect(Number(over.headers.get('Retry-After'))).toBeGreaterThan(0);
    // ping 不受限流影響
    expect((await api.fetch(rawCall(token, 3000, 'ping'))).status).toBe(200);
  });

  it('以憑證為單位：同一使用者的另一張存取權杖不受影響', async () => {
    const a = await createToken(READ);
    const b = await createToken(READ);
    for (let i = 0; i < 61; i++) await api.fetch(rawCall(a.token, i));
    expect((await api.fetch(rawCall(a.token, 99))).status).toBe(429);
    expect((await api.fetch(rawCall(b.token, 1))).status).toBe(200);
  });
});

describe('api_logs', () => {
  it('/mcp 的請求寫入 api_logs（已驗證身分的 4xx 也記，例如 429）', async () => {
    await db.prepare("DELETE FROM api_logs WHERE path = '/mcp'").run();
    const { token } = await createToken(READ);
    for (let i = 0; i < 61; i++) await api.fetch(rawCall(token, i));
    const { results } = await db.prepare("SELECT method, status, source FROM api_logs WHERE path = '/mcp'").all<{ method: string; status: number; source: string }>();
    expect(results).toContainEqual({ method: 'POST', status: 429, source: 'delegated' });
  });
});
