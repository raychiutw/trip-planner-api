/**
 * 公開 MCP 的建立行程與封存行程工具（#118、ADR-0014）。
 *
 * 走 HTTP 邊界：存取權杖 → 官方 MCP client 連 `/mcp` → 呼叫工具。鎖住：
 * 建立類（新建、匯入、從分享連結複製）與封存都要 trips:write；行程範圍為「指定行程」的權杖不能建立行程
 * （新行程不在範圍內，建立後無法存取）；封存限擁有者；寫入記 audit_log（changedBy＝pat:<id>）。
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createTestDb, disposeMiniflare } from './setup';
import { mockEnv, seedTrip, seedUser, userIdFor } from './helpers';
import { sessionFor } from './account-session-helper';
import { createApi, type Api } from './http';

const OWNER = 'mcp-ca-owner@test.com';
const MEMBER = 'mcp-ca-member@test.com';
const TRIP = 'mcp-ca-trip';

let db: D1Database;
let api: Api;
let ownerSession: string;
let memberSession: string;

beforeAll(async () => {
  db = await createTestDb();
  api = createApi({ env: mockEnv(db, { SESSION_SECRET: 'test-secret-32-chars-long-enough' }) });
  await seedTrip(db, { id: TRIP, owner: OWNER, published: 0 });
  await seedUser(db, MEMBER);
  await db.prepare('INSERT INTO trip_permissions (user_id, trip_id, role) VALUES (?, ?, ?)').bind(userIdFor(MEMBER), TRIP, 'member').run();
  ownerSession = (await sessionFor(db, OWNER, userIdFor(OWNER))).bearer;
  memberSession = (await sessionFor(db, MEMBER, userIdFor(MEMBER))).bearer;
});

beforeEach(async () => {
  await db.prepare('DELETE FROM access_tokens').run();
  await db.prepare('DELETE FROM rate_limit_buckets').run();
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

async function connect(token: string): Promise<Client> {
  const client = new Client({ name: 'test-tool', version: '1.0.0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
  const transport = new StreamableHTTPClientTransport(new URL('https://test.com/mcp'), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
    fetch: (input, init) => api.fetch(new Request(input, init)),
  });
  await client.connect(transport);
  return client;
}

type ToolResult = Awaited<ReturnType<Client['callTool']>>;
const text = (r: ToolResult) => (r.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? '').join('');
const data = <T = Record<string, unknown>>(r: ToolResult) => r.structuredContent as T;

async function auditFor(tripId: string, table: string, action: string): Promise<string | undefined> {
  const row = await db.prepare('SELECT changed_by FROM audit_log WHERE trip_id = ? AND table_name = ? AND action = ? ORDER BY id DESC LIMIT 1')
    .bind(tripId, table, action).first<{ changed_by: string }>();
  return row?.changed_by;
}

const ownerOf = async (tripId: string) =>
  (await db.prepare('SELECT owner_user_id FROM trips WHERE id = ?').bind(tripId).first<{ owner_user_id: string }>())?.owner_user_id;

describe('建立行程（trips:write）', () => {
  it('createTrip：全部行程範圍＋trips:write 可建立，新行程歸使用者，audit_log.changedBy 標成 pat:<id>', async () => {
    const { token, id } = await createToken({ scopes: ['trips:write'] });
    const client = await connect(token);
    const r = await client.callTool({ name: 'createTrip', arguments: { name: 'MCP 新行程', startDate: '2027-03-01', endDate: '2027-03-03' } });
    expect(r.isError, text(r)).toBeFalsy();
    const created = data<{ tripId: string; daysCreated: number }>(r);
    expect(created.daysCreated).toBe(3);
    expect(await ownerOf(created.tripId)).toBe(userIdFor(OWNER));
    expect(await auditFor(created.tripId, 'trips', 'insert')).toBe(`pat:${id}`);
    await client.close();
  });

  it('createTrip：沒給國家不補 JP；國家代碼不在常去國家清單內回工具錯誤', async () => {
    const client = await connect((await createToken({ scopes: ['trips:write'] })).token);
    const r = await client.callTool({ name: 'createTrip', arguments: { name: 'MCP 無國家', startDate: '2027-03-01', endDate: '2027-03-01' } });
    expect(r.isError, text(r)).toBeFalsy();
    const { tripId } = data<{ tripId: string }>(r);
    const row = await db.prepare('SELECT countries FROM trips WHERE id = ?').bind(tripId).first<{ countries: string | null }>();
    expect(row?.countries).toBeNull();

    const bad = await client.callTool({ name: 'createTrip', arguments: { name: 'MCP 錯國家', startDate: '2027-03-01', endDate: '2027-03-01', countries: 'XX' } });
    expect(bad.isError).toBe(true);
    expect(text(bad)).toContain('XX');
    await client.close();
  });

  it('createTrip：行程範圍為指定行程的權杖不能建立（清楚的工具錯誤）；沒有 trips:write 也不能', async () => {
    const count = async () => (await db.prepare('SELECT COUNT(*) AS n FROM trips WHERE owner_user_id = ?').bind(userIdFor(OWNER)).first<{ n: number }>())!.n;
    const before = await count();
    const args = { name: 'MCP 不該建立', startDate: '2027-03-01', endDate: '2027-03-01' };

    const selected = await connect((await createToken({ scopes: ['trips:write'], tripRange: { kind: 'selected', tripIds: [TRIP] } })).token);
    const r1 = await selected.callTool({ name: 'createTrip', arguments: args });
    expect(r1.isError).toBe(true);
    expect(text(r1)).toContain('PERM_DENIED');
    expect(text(r1)).toContain('指定行程');
    await selected.close();

    const noWrite = await connect((await createToken({ scopes: ['trips:read', 'trips:manage', 'trips:delete'] })).token);
    const r2 = await noWrite.callTool({ name: 'createTrip', arguments: args });
    expect(r2.isError).toBe(true);
    expect(text(r2)).toContain('trips:write');
    await noWrite.close();

    expect(await count()).toBe(before);
  });

  it('importTrip：以匯出檔建立新行程，audit_log 記 pat:<id>；指定行程範圍的權杖不能匯入', async () => {
    const exported = {
      schemaVersion: 1,
      meta: { name: 'MCP 匯入行程', title: 'MCP 匯入行程', countries: 'JP' },
      days: [{ dayNum: 1, date: '2027-04-01', dayOfWeek: '四', label: '第一天',
        timeline: [{ sortOrder: 1, stopPois: [{ sortOrder: 1, name: 'MCP 匯入景點', type: 'attraction' }] }] }],
    };
    const selected = await connect((await createToken({ scopes: ['trips:write'], tripRange: { kind: 'selected', tripIds: [TRIP] } })).token);
    const denied = await selected.callTool({ name: 'importTrip', arguments: { data: exported } });
    expect(denied.isError).toBe(true);
    expect(text(denied)).toContain('指定行程');
    await selected.close();

    const { token, id } = await createToken({ scopes: ['trips:write'] });
    const client = await connect(token);
    const r = await client.callTool({ name: 'importTrip', arguments: { data: exported } });
    expect(r.isError, text(r)).toBeFalsy();
    const created = data<{ tripId: string; daysCreated: number }>(r);
    expect(created.daysCreated).toBe(1);
    expect(await ownerOf(created.tripId)).toBe(userIdFor(OWNER));
    expect(await auditFor(created.tripId, 'trips', 'insert')).toBe(`pat:${id}`);
    await client.close();
  });

  it('cloneSharedTrip：從分享連結複製成自己的新行程，audit_log 記 pat:<id>；指定行程範圍不行；未知連結回 NOT_FOUND', async () => {
    const share = await api.request('POST', `/api/trips/${TRIP}/shares`, { as: OWNER, json: {} });
    expect(share.ok).toBe(true);
    const shareToken = (await share.json() as { token: string }).token;

    const selected = await connect((await createToken({ scopes: ['trips:write'], tripRange: { kind: 'selected', tripIds: [TRIP] } }, memberSession)).token);
    const denied = await selected.callTool({ name: 'cloneSharedTrip', arguments: { shareToken } });
    expect(denied.isError).toBe(true);
    expect(text(denied)).toContain('指定行程');
    await selected.close();

    const { token, id } = await createToken({ scopes: ['trips:write'] }, memberSession);
    const client = await connect(token);
    const unknown = await client.callTool({ name: 'cloneSharedTrip', arguments: { shareToken: 'unknown-share-token-123456789' } });
    expect(unknown.isError).toBe(true);
    expect(text(unknown)).toContain('DATA_NOT_FOUND（HTTP 404）');

    const r = await client.callTool({ name: 'cloneSharedTrip', arguments: { shareToken } });
    expect(r.isError, text(r)).toBeFalsy();
    const created = data<{ tripId: string }>(r);
    expect(created.tripId).not.toBe(TRIP);
    expect(await ownerOf(created.tripId)).toBe(userIdFor(MEMBER));
    expect(await auditFor(created.tripId, 'trips', 'insert')).toBe(`pat:${id}`);
    await client.close();
  });
});

describe('封存行程（trips:write，限擁有者）', () => {
  const archivedAt = async () => (await db.prepare('SELECT archived_at FROM trips WHERE id = ?').bind(TRIP).first<{ archived_at: string | null }>())?.archived_at ?? null;

  it('member 拿 trips:write、行程範圍外、沒有 trips:write 都不能封存', async () => {
    await seedTrip(db, { id: 'mcp-ca-other', owner: OWNER, published: 0 });
    for (const [label, body, bearer] of [
      ['member＋trips:write', { scopes: ['trips:write'] }, memberSession],
      ['行程範圍外', { scopes: ['trips:write'], tripRange: { kind: 'selected', tripIds: ['mcp-ca-other'] } }, ownerSession],
      ['只有 trips:manage', { scopes: ['trips:read', 'trips:manage', 'trips:delete'] }, ownerSession],
    ] as const) {
      const c = await connect((await createToken(body, bearer)).token);
      const r = await c.callTool({ name: 'archiveTrip', arguments: { tripId: TRIP } });
      expect(r.isError, label).toBe(true);
      expect(await archivedAt(), label).toBeNull();
      await c.close();
    }
  });

  it('擁有者＋trips:write（指定行程範圍內也可）能封存與取消封存，audit_log 記 pat:<id>', async () => {
    const { token, id } = await createToken({ scopes: ['trips:write'], tripRange: { kind: 'selected', tripIds: [TRIP] } });
    const client = await connect(token);
    const r = await client.callTool({ name: 'archiveTrip', arguments: { tripId: TRIP } });
    expect(r.isError, text(r)).toBeFalsy();
    expect(data<{ archivedAt: string | null }>(r).archivedAt).toBeTruthy();
    expect(await archivedAt()).not.toBeNull();
    expect(await auditFor(TRIP, 'trips', 'update')).toBe(`pat:${id}`);

    const u = await client.callTool({ name: 'unarchiveTrip', arguments: { tripId: TRIP } });
    expect(u.isError, text(u)).toBeFalsy();
    expect(data<{ archivedAt: string | null }>(u).archivedAt).toBeNull();
    expect(await archivedAt()).toBeNull();
    await client.close();
  });
});

describe('既有憑證行為不變', () => {
  it('自家受限 token（restrictTrip）照舊不能建立行程；第一方 session 照舊可以', async () => {
    const body = { name: 'REST 建立', startDate: '2027-05-01', endDate: '2027-05-01' };
    expect((await api.request('POST', '/api/trips', { as: OWNER, restrictTrip: TRIP, json: body })).status).toBe(403);
    expect((await api.request('POST', '/api/trips', { as: OWNER, json: body })).status).toBe(201);
  });
});

describe('工具清單', () => {
  it('建立與封存工具都列出，皆非唯讀、非破壞性', async () => {
    const client = await connect((await createToken({ scopes: ['trips:read'] })).token);
    const tools = (await client.listTools()).tools;
    for (const n of ['createTrip', 'importTrip', 'cloneSharedTrip', 'archiveTrip', 'unarchiveTrip']) {
      const t = tools.find((x) => x.name === n);
      expect(t, n).toBeDefined();
      expect(t!.annotations?.readOnlyHint, n).toBe(false);
      expect(t!.annotations?.destructiveHint, n).toBe(false);
    }
    await client.close();
  });
});
