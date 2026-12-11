/**
 * 公開 MCP 工具輸出的個資遮罩（#117、ADR-0012 資料最小化）。
 *
 * 走 HTTP 邊界：存取權杖 → 官方 MCP client 連 `/mcp` → 呼叫工具。鎖住：
 * 其他成員的 email 不交給第三方（只留顯示名稱）、緊急聯絡人電話與 email 遮罩、
 * 使用者本人的 email 照給；第一方 REST 回應不受影響。
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createTestDb, disposeMiniflare } from './setup';
import { mockEnv, seedTrip, seedUser, userIdFor } from './helpers';
import { sessionFor } from './account-session-helper';
import { createApi, type Api } from './http';

const OWNER = 'mcp-pii-owner@test.com';
const MEMBER = 'mcp-pii-member@test.com';
const TRIP = 'mcp-pii-trip';

let db: D1Database;
let api: Api;
let ownerSession: string;

beforeAll(async () => {
  db = await createTestDb();
  api = createApi({ env: mockEnv(db, { SESSION_SECRET: 'test-secret-32-chars-long-enough' }) });
  await seedTrip(db, { id: TRIP, owner: OWNER, published: 0 });
  await seedUser(db, MEMBER);
  await db.prepare('INSERT OR IGNORE INTO trip_permissions (user_id, trip_id, role) VALUES (?, ?, ?)').bind(userIdFor(OWNER), TRIP, 'owner').run();
  await db.prepare('INSERT INTO trip_permissions (user_id, trip_id, role) VALUES (?, ?, ?)').bind(userIdFor(MEMBER), TRIP, 'member').run();
  ownerSession = (await sessionFor(db, OWNER, userIdFor(OWNER))).bearer;
});

beforeEach(async () => {
  await db.prepare('DELETE FROM access_tokens').run();
  await db.prepare('DELETE FROM rate_limit_buckets').run();
});

afterAll(async () => {
  await disposeMiniflare();
});

async function connect(scopes: string[]): Promise<Client> {
  const res = await api.request('POST', '/api/account/access-tokens', { bearer: ownerSession, json: { name: 'tool', expiresInDays: 30, scopes } });
  expect(res.status).toBe(201);
  const { token } = await res.json() as { token: string };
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

describe('listMembers', () => {
  it('其他成員只留顯示名稱，不含 email；本人 email 照給', async () => {
    const client = await connect(['trips:manage']);
    const r = await client.callTool({ name: 'listMembers', arguments: { tripId: TRIP } });
    expect(r.isError, text(r)).toBeFalsy();
    const members = data<{ members: Array<Record<string, unknown>> }>(r).members;
    const me = members.find((m) => m.userId === userIdFor(OWNER));
    const other = members.find((m) => m.userId === userIdFor(MEMBER));
    expect(me?.email).toBe(OWNER);
    expect(other).toBeDefined();
    expect(other).not.toHaveProperty('email');
    expect(text(r)).not.toContain(MEMBER);
    await client.close();
  });
});

describe('listRequests', () => {
  it('其他成員送出的請求不含 submittedBy email（留顯示名稱）；本人的照給', async () => {
    await db.prepare("INSERT INTO trip_requests (trip_id, message, submitted_by, status) VALUES (?, '本人請求', ?, 'completed')").bind(TRIP, OWNER).run();
    await db.prepare("INSERT INTO trip_requests (trip_id, message, submitted_by, status) VALUES (?, '旅伴請求', ?, 'completed')").bind(TRIP, MEMBER).run();
    const client = await connect(['trips:read']);
    const r = await client.callTool({ name: 'listRequests', arguments: { tripId: TRIP } });
    expect(r.isError, text(r)).toBeFalsy();
    const items = data<{ items: Array<Record<string, unknown>> }>(r).items;
    const mine = items.find((i) => i.message === '本人請求');
    const other = items.find((i) => i.message === '旅伴請求');
    expect(mine?.submittedBy).toBe(OWNER);
    expect(other).not.toHaveProperty('submittedBy');
    expect(other?.submittedByDisplayName).toBe('mcp-pii-member');
    expect(text(r)).not.toContain(MEMBER);
    await client.close();
  });
});

describe('getTripNotes', () => {
  it('緊急聯絡人的電話與 email 被遮罩，其他欄位照給', async () => {
    await db.prepare("INSERT INTO trip_emergency_contacts (trip_id, sort_order, name, relationship, phone, email, kind) VALUES (?, 1, '王小明', '父親', '0912-345-678', 'dad@example.com', 'personal')").bind(TRIP).run();
    const client = await connect(['trips:read']);
    const r = await client.callTool({ name: 'getTripNotes', arguments: { tripId: TRIP } });
    expect(r.isError, text(r)).toBeFalsy();
    const contact = data<{ emergencyContacts: Array<Record<string, unknown>> }>(r).emergencyContacts[0];
    expect(contact).toMatchObject({ name: '王小明', relationship: '父親', kind: 'personal' });
    expect(contact).not.toHaveProperty('phone');
    expect(contact).not.toHaveProperty('email');
    expect(text(r)).not.toContain('0912-345-678');
    expect(text(r)).not.toContain('dad@example.com');
    await client.close();
  });
});

describe('listMyTrips／getTrip', () => {
  const SHARED = 'mcp-pii-shared'; // MEMBER 擁有、OWNER 是成員

  beforeAll(async () => {
    await seedTrip(db, { id: SHARED, owner: MEMBER, published: 0 });
    await db.prepare('INSERT INTO trip_permissions (user_id, trip_id, role) VALUES (?, ?, ?)').bind(userIdFor(OWNER), SHARED, 'member').run();
  });

  it('listMyTrips：別人擁有的行程不含擁有者 email（留 ownerDisplayName）；自己擁有的照給', async () => {
    const client = await connect(['trips:read']);
    const r = await client.callTool({ name: 'listMyTrips', arguments: {} });
    expect(r.isError, text(r)).toBeFalsy();
    const trips = data<{ trips: Array<Record<string, unknown>> }>(r).trips;
    const mine = trips.find((t) => t.tripId === TRIP);
    const shared = trips.find((t) => t.tripId === SHARED);
    expect(mine?.owner).toBe(OWNER);
    expect(shared).toBeDefined();
    expect(shared).not.toHaveProperty('owner');
    expect(shared?.ownerDisplayName).toBe('mcp-pii-member');
    expect(text(r)).not.toContain(MEMBER);
    await client.close();
  });

  it('getTrip：別人擁有的行程輸出不含擁有者 email', async () => {
    const client = await connect(['trips:read']);
    const r = await client.callTool({ name: 'getTrip', arguments: { tripId: SHARED } });
    expect(r.isError, text(r)).toBeFalsy();
    expect(text(r)).not.toContain(MEMBER);
    await client.close();
  });
});

describe('listInvitations', () => {
  it('受邀 email 照給：擁有者自己輸入的、revokeInvitation 要用它當鍵', async () => {
    const INVITEE = 'mcp-pii-invitee@test.com';
    await db.prepare("INSERT INTO trip_invitations (token_hash, trip_id, invited_email, role, invited_by, expires_at) VALUES ('mcp-pii-hash', ?, ?, 'member', ?, datetime('now', '+7 days'))")
      .bind(TRIP, INVITEE, userIdFor(OWNER)).run();
    const client = await connect(['trips:manage']);
    const r = await client.callTool({ name: 'listInvitations', arguments: { tripId: TRIP } });
    expect(r.isError, text(r)).toBeFalsy();
    expect(data<{ items: Array<Record<string, unknown>> }>(r).items).toEqual([expect.objectContaining({ invitedEmail: INVITEE })]);
    await client.close();
  });
});

describe('第一方 REST 不受影響', () => {
  it('成員、請求、筆記、我的行程的 REST 回應仍含其他成員 email 與緊急聯絡人電話', async () => {
    const get = async (path: string) => {
      const res = await api.request('GET', path, { as: OWNER });
      expect(res.status, path).toBe(200);
      return res.text();
    };
    expect(await get(`/api/permissions?tripId=${TRIP}`)).toContain(MEMBER);
    expect(await get(`/api/requests?tripId=${TRIP}&limit=20`)).toContain(MEMBER);
    expect(await get(`/api/trips/${TRIP}/notes`)).toContain('0912-345-678');
    expect(await get('/api/my-trips')).toContain(MEMBER);
  });
});
