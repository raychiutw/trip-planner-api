/**
 * 公開 MCP 的刪除、管理與收藏工具（#110、ADR-0014）。
 *
 * 走 HTTP 邊界：存取權杖 → 官方 MCP client 連 `/mcp` → 呼叫工具。鎖住：
 * 存取範圍與成員角色取交集（member 拿 trips:manage 也不能做擁有者層級操作）、行程範圍、
 * 刪除與管理類寫入記 audit_log（changedBy＝pat:<id>）、沒有任何帳號層級工具。
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createTestDb, disposeMiniflare } from './setup';
import { getDayId, mockEnv, seedEntry, seedPoi, seedTrip, seedUser, userIdFor } from './helpers';
import { sessionFor } from './account-session-helper';
import { createApi, type Api } from './http';

const OWNER = 'mcp-dm-owner@test.com';
const MEMBER = 'mcp-dm-member@test.com';
const VIEWER = 'mcp-dm-viewer@test.com';
const TRIP = 'mcp-dm-trip';
const TRIP_OTHER = 'mcp-dm-other'; // OWNER 擁有，用來測行程範圍

let db: D1Database;
let api: Api;
let ownerSession: string;
let memberSession: string;
let viewerSession: string;

async function setRole(tripId: string, email: string, role: string): Promise<void> {
  await db.prepare('DELETE FROM trip_permissions WHERE trip_id = ? AND user_id = ?').bind(tripId, userIdFor(email)).run();
  await db.prepare('INSERT INTO trip_permissions (user_id, trip_id, role) VALUES (?, ?, ?)').bind(userIdFor(email), tripId, role).run();
}

beforeAll(async () => {
  db = await createTestDb();
  api = createApi({ env: mockEnv(db, { SESSION_SECRET: 'test-secret-32-chars-long-enough' }) });
  await seedTrip(db, { id: TRIP, owner: OWNER, published: 0 });
  await seedTrip(db, { id: TRIP_OTHER, owner: OWNER, published: 0 });
  await seedUser(db, MEMBER);
  await seedUser(db, VIEWER);
  await setRole(TRIP, MEMBER, 'member');
  await setRole(TRIP, VIEWER, 'viewer');
  ownerSession = (await sessionFor(db, OWNER, userIdFor(OWNER))).bearer;
  memberSession = (await sessionFor(db, MEMBER, userIdFor(MEMBER))).bearer;
  viewerSession = (await sessionFor(db, VIEWER, userIdFor(VIEWER))).bearer;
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

async function lastAudit(table: string, action: string): Promise<string | undefined> {
  const row = await db.prepare('SELECT changed_by FROM audit_log WHERE table_name = ? AND action = ? ORDER BY id DESC LIMIT 1').bind(table, action).first<{ changed_by: string }>();
  return row?.changed_by;
}

describe('刪除類工具（trips:delete）', () => {
  it('deleteEntry：有 trips:delete 才能刪，audit_log.changedBy 標成 pat:<id>', async () => {
    const entryId = await seedEntry(db, await getDayId(db, TRIP, 1));
    const writeOnly = await connect((await createToken({ scopes: ['trips:write'] })).token);
    const denied = await writeOnly.callTool({ name: 'deleteEntry', arguments: { tripId: TRIP, entryId } });
    expect(denied.isError).toBe(true);
    expect(text(denied)).toContain('trips:delete');
    await writeOnly.close();

    const { token, id } = await createToken({ scopes: ['trips:read', 'trips:delete'] });
    const client = await connect(token);
    const r = await client.callTool({ name: 'deleteEntry', arguments: { tripId: TRIP, entryId } });
    expect(r.isError, text(r)).toBeFalsy();
    expect(await db.prepare('SELECT 1 FROM trip_entries WHERE id = ?').bind(entryId).first()).toBeNull();
    expect(await lastAudit('trip_entries', 'delete')).toBe(`pat:${id}`);
    await client.close();
  });

  it('removeAlternate：移除備選；viewer 即使有 trips:delete 也不能刪', async () => {
    const master = await seedPoi(db, { name: 'dm 正選' });
    const alt = await seedPoi(db, { name: 'dm 備選' });
    const entryId = await seedEntry(db, await getDayId(db, TRIP, 2), { poiId: master });
    await db.prepare('INSERT INTO trip_entry_pois (entry_id, poi_id, sort_order) VALUES (?, ?, 2)').bind(entryId, alt).run();

    const viewer = await connect((await createToken({ scopes: ['trips:read', 'trips:delete'] }, viewerSession)).token);
    const denied = await viewer.callTool({ name: 'removeAlternate', arguments: { tripId: TRIP, entryId, poiId: alt } });
    expect(denied.isError).toBe(true);
    expect(text(denied)).toContain('PERM_DENIED');
    await viewer.close();

    const { token, id } = await createToken({ scopes: ['trips:delete'] }, memberSession);
    const client = await connect(token);
    const r = await client.callTool({ name: 'removeAlternate', arguments: { tripId: TRIP, entryId, poiId: alt } });
    expect(r.isError, text(r)).toBeFalsy();
    expect(data(r)).toMatchObject({ entryId, poiId: alt });
    expect(await db.prepare('SELECT 1 FROM trip_entry_pois WHERE entry_id = ? AND poi_id = ?').bind(entryId, alt).first()).toBeNull();
    expect(await lastAudit('trip_entry_pois', 'delete')).toBe(`pat:${id}`);
    await client.close();
  });

  it('deleteTrip：只有擁有者能刪；member 拿 trips:delete、行程範圍外、只有 trips:write 都不行', async () => {
    const DOOMED = 'mcp-dm-doomed';
    await seedTrip(db, { id: DOOMED, owner: OWNER, published: 0 });
    await setRole(DOOMED, MEMBER, 'member');
    const exists = async () => !!(await db.prepare('SELECT 1 FROM trips WHERE id = ?').bind(DOOMED).first());

    for (const [label, body, bearer] of [
      ['member＋trips:delete', { scopes: ['trips:delete'] }, memberSession],
      ['行程範圍外', { scopes: ['trips:delete'], tripRange: { kind: 'selected', tripIds: [TRIP_OTHER] } }, ownerSession],
      ['只有 trips:write', { scopes: ['trips:write'] }, ownerSession],
    ] as const) {
      const c = await connect((await createToken(body, bearer)).token);
      const r = await c.callTool({ name: 'deleteTrip', arguments: { tripId: DOOMED } });
      expect(r.isError, label).toBe(true);
      expect(await exists(), label).toBe(true);
      await c.close();
    }

    const { token, id } = await createToken({ scopes: ['trips:delete'], tripRange: { kind: 'selected', tripIds: [DOOMED] } });
    const client = await connect(token);
    const r = await client.callTool({ name: 'deleteTrip', arguments: { tripId: DOOMED } });
    expect(r.isError, text(r)).toBeFalsy();
    expect(await exists()).toBe(false);
    expect(await lastAudit('trips', 'delete')).toBe(`pat:${id}`);
    await client.close();
  });
});

describe('管理類工具（trips:manage）', () => {
  it('成員管理：擁有者＋trips:manage 可列出、邀請、改角色、移除；member 拿 trips:manage 一律拒絕', async () => {
    const memberClient = await connect((await createToken({ scopes: ['trips:manage'] }, memberSession)).token);
    for (const [name, args] of [
      ['listMembers', { tripId: TRIP }],
      ['inviteMember', { tripId: TRIP, email: 'nope@test.com', role: 'viewer' }],
    ] as const) {
      const r = await memberClient.callTool({ name, arguments: args });
      expect(r.isError, name).toBe(true);
    }
    await memberClient.close();
    expect(await db.prepare("SELECT 1 FROM trip_invitations WHERE invited_email = 'nope@test.com'").first()).toBeNull();

    const writeOnly = await connect((await createToken({ scopes: ['trips:write'] })).token);
    const noScope = await writeOnly.callTool({ name: 'listMembers', arguments: { tripId: TRIP } });
    expect(text(noScope)).toContain('trips:manage');
    await writeOnly.close();

    const { token, id } = await createToken({ scopes: ['trips:manage'] });
    const client = await connect(token);
    const list = await client.callTool({ name: 'listMembers', arguments: { tripId: TRIP } });
    expect(list.isError, text(list)).toBeFalsy();
    const members = data<{ members: Array<{ id: number; userId: string; role: string }> }>(list).members;
    expect(members.map((m) => m.role).sort()).toEqual(['member', 'owner', 'viewer']);

    const invite = await client.callTool({ name: 'inviteMember', arguments: { tripId: TRIP, email: 'mcp-dm-new@test.com', role: 'viewer' } });
    expect(invite.isError, text(invite)).toBeFalsy();
    expect(await lastAudit('trip_invitations', 'insert')).toBe(`pat:${id}`);

    const pending = await client.callTool({ name: 'listInvitations', arguments: { tripId: TRIP } });
    expect(pending.isError, text(pending)).toBeFalsy();
    expect(data<{ items: Array<{ invitedEmail: string }> }>(pending).items.map((i) => i.invitedEmail)).toContain('mcp-dm-new@test.com');
    const revoke = await client.callTool({ name: 'revokeInvitation', arguments: { tripId: TRIP, email: 'mcp-dm-new@test.com' } });
    expect(revoke.isError, text(revoke)).toBeFalsy();
    expect(await lastAudit('trip_invitations', 'delete')).toBe(`pat:${id}`);

    const viewerRow = members.find((m) => m.userId === userIdFor(VIEWER))!;
    const patch = await client.callTool({ name: 'updateMemberRole', arguments: { permissionId: viewerRow.id, role: 'member' } });
    expect(patch.isError, text(patch)).toBeFalsy();
    expect(await lastAudit('trip_permissions', 'update')).toBe(`pat:${id}`);
    const remove = await client.callTool({ name: 'removeMember', arguments: { permissionId: viewerRow.id } });
    expect(remove.isError, text(remove)).toBeFalsy();
    expect(await lastAudit('trip_permissions', 'delete')).toBe(`pat:${id}`);
    await setRole(TRIP, VIEWER, 'viewer');

    const ownerRow = members.find((m) => m.role === 'owner')!;
    const removeOwner = await client.callTool({ name: 'removeMember', arguments: { permissionId: ownerRow.id } });
    expect(removeOwner.isError).toBe(true);
    await client.close();
  });

  it('成員管理也受行程範圍限制', async () => {
    const client = await connect((await createToken({ scopes: ['trips:manage'], tripRange: { kind: 'selected', tripIds: [TRIP_OTHER] } })).token);
    const r = await client.callTool({ name: 'listMembers', arguments: { tripId: TRIP } });
    expect(r.isError).toBe(true);
    await client.close();
  });

  it('分享連結：擁有者或成員＋trips:manage 可建立、修改、撤銷、刪除，並記 audit_log；viewer 與只有 trips:write 的不行', async () => {
    for (const [label, body, bearer] of [
      ['viewer＋trips:manage', { scopes: ['trips:manage'] }, viewerSession],
      ['只有 trips:write', { scopes: ['trips:write'] }, memberSession],
    ] as const) {
      const c = await connect((await createToken(body, bearer)).token);
      const r = await c.callTool({ name: 'createShare', arguments: { tripId: TRIP, label: label } });
      expect(r.isError, label).toBe(true);
      await c.close();
    }

    const { token, id } = await createToken({ scopes: ['trips:manage'] }, memberSession);
    const client = await connect(token);
    const created = await client.callTool({ name: 'createShare', arguments: { tripId: TRIP, label: 'MCP 分享' } });
    expect(created.isError, text(created)).toBeFalsy();
    const shareId = data<{ id: number; url: string }>(created).id;
    expect(data<{ url: string }>(created).url).toMatch(/^\/s\//);
    expect(await lastAudit('trip_shares', 'insert')).toBe(`pat:${id}`);

    const list = await client.callTool({ name: 'listShares', arguments: { tripId: TRIP } });
    expect(list.isError, text(list)).toBeFalsy();
    const listed = data<{ shares: Array<{ id: number; visibleSections: unknown }> }>(list).shares.find((x) => x.id === shareId);
    expect(listed?.visibleSections).toEqual(['flights', 'lodgings', 'pretrip']);

    const upd = await client.callTool({ name: 'updateShare', arguments: { tripId: TRIP, shareId, action: 'update', label: '改名' } });
    expect(upd.isError, text(upd)).toBeFalsy();
    expect(await lastAudit('trip_shares', 'update')).toBe(`pat:${id}`);
    const rev = await client.callTool({ name: 'updateShare', arguments: { tripId: TRIP, shareId, action: 'revoke' } });
    expect(rev.isError, text(rev)).toBeFalsy();
    const del = await client.callTool({ name: 'deleteShare', arguments: { tripId: TRIP, shareId } });
    expect(del.isError, text(del)).toBeFalsy();
    expect(await lastAudit('trip_shares', 'delete')).toBe(`pat:${id}`);
    await client.close();
  });
});

describe('收藏工具（favorites:read／favorites:write）', () => {
  it('addFavorite → listFavorites → removeFavorite；範圍不足各自拒絕；刪除記 audit_log', async () => {
    const poi = await seedPoi(db, { name: 'dm 收藏 POI' });
    const readOnly = await connect((await createToken({ scopes: ['favorites:read'] })).token);
    const denied = await readOnly.callTool({ name: 'addFavorite', arguments: { poiId: poi } });
    expect(text(denied)).toContain('favorites:write');
    await readOnly.close();
    const tripsOnly = await connect((await createToken({ scopes: ['trips:write'] })).token);
    expect(text(await tripsOnly.callTool({ name: 'listFavorites', arguments: {} }))).toContain('favorites:read');
    await tripsOnly.close();

    const { token, id } = await createToken({ scopes: ['favorites:write'] });
    const client = await connect(token);
    const added = await client.callTool({ name: 'addFavorite', arguments: { poiId: poi, note: '想去' } });
    expect(added.isError, text(added)).toBeFalsy();
    const favId = data<{ id: number }>(added).id;
    const list = await client.callTool({ name: 'listFavorites', arguments: {} });
    expect(list.isError, text(list)).toBeFalsy();
    expect(data<{ favorites: Array<{ id: number }> }>(list).favorites.map((f) => f.id)).toContain(favId);
    const removed = await client.callTool({ name: 'removeFavorite', arguments: { favoriteId: favId } });
    expect(removed.isError, text(removed)).toBeFalsy();
    expect(await lastAudit('poi_favorites', 'delete')).toBe(`pat:${id}`);
    await client.close();
  });

  it('listFavorites 的 usages 只列出行程範圍內的行程', async () => {
    const poi = await seedPoi(db, { name: 'dm 跨行程 POI' });
    await seedEntry(db, await getDayId(db, TRIP, 3), { poiId: poi });
    await seedEntry(db, await getDayId(db, TRIP_OTHER, 3), { poiId: poi });
    await db.prepare('INSERT INTO poi_favorites (user_id, poi_id) VALUES (?, ?)').bind(userIdFor(OWNER), poi).run();
    const client = await connect((await createToken({ scopes: ['favorites:read'], tripRange: { kind: 'selected', tripIds: [TRIP] } })).token);
    const list = await client.callTool({ name: 'listFavorites', arguments: {} });
    expect(list.isError, text(list)).toBeFalsy();
    const fav = data<{ favorites: Array<{ poiId: number; usages: Array<{ tripId: string }> }> }>(list).favorites.find((f) => f.poiId === poi)!;
    expect(fav.usages.map((u) => u.tripId)).toEqual([TRIP]);
    await client.close();
  });

  it('addFavoriteToTrip：要 trips:write＋favorites:read，audit_log.changedBy 標成 pat:<id>', async () => {
    const poi = await seedPoi(db, { name: 'dm 加入行程 POI' });
    const fav = await db.prepare('INSERT INTO poi_favorites (user_id, poi_id) VALUES (?, ?) RETURNING id').bind(userIdFor(OWNER), poi).first<{ id: number }>();
    const args = { favoriteId: fav!.id, tripId: TRIP, dayNum: 1, startTime: '20:00', endTime: '21:00' };

    const writeOnly = await connect((await createToken({ scopes: ['trips:write'] })).token);
    const denied = await writeOnly.callTool({ name: 'addFavoriteToTrip', arguments: args });
    expect(denied.isError).toBe(true);
    await writeOnly.close();

    const { token, id } = await createToken({ scopes: ['trips:write', 'favorites:read'] });
    const client = await connect(token);
    const r = await client.callTool({ name: 'addFavoriteToTrip', arguments: args });
    expect(r.isError, text(r)).toBeFalsy();
    expect(await lastAudit('trip_entries', 'insert')).toBe(`pat:${id}`);
    await client.close();
  });
});

describe('工具清單', () => {
  it('沒有任何帳號層級工具；刪除類工具標 destructiveHint', async () => {
    const client = await connect((await createToken({ scopes: ['trips:read'] })).token);
    const tools = (await client.listTools()).tools;
    const names = tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining([
      'deleteEntry', 'removeAlternate', 'deleteTrip',
      'listMembers', 'inviteMember', 'updateMemberRole', 'removeMember', 'listInvitations', 'revokeInvitation',
      'listShares', 'createShare', 'updateShare', 'deleteShare',
      'listFavorites', 'addFavorite', 'removeFavorite', 'addFavoriteToTrip',
    ]));
    expect(names.filter((n) => /account|password|session|token|profile|connected|consent|notification/i.test(n))).toEqual([]);
    const ann = (n: string) => tools.find((t) => t.name === n)!.annotations;
    for (const n of ['deleteEntry', 'removeAlternate', 'deleteTrip', 'removeMember', 'deleteShare']) expect(ann(n)?.destructiveHint, n).toBe(true);
    expect(ann('addEntry')?.destructiveHint).toBe(false);
    expect(ann('listFavorites')?.readOnlyHint).toBe(true);
    await client.close();
  });
});
