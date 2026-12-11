/**
 * 委派憑證（存取權杖、MCP OAuth token）的權限判斷（#1765、ADR-0014）。
 *
 * 委派憑證不套用 `restrictTrip` 與第一方 client 的豁免：一律檢查存取範圍＋行程範圍，
 * 再與當下的成員角色取交集。測在三個行程 chokepoint（hasPermission／hasWritePermission／
 * requireTripReadAccess）與帳號、擁有者層級守衛上，用真的 migrated D1。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createTestDb, disposeMiniflare } from './setup';
import { mockAuth, mockEnv, seedTrip, seedUser, userIdFor } from './helpers';
import {
  assertDelegatedScopeAllowed,
  assertNotTripRestricted,
  hasPermission,
  hasWritePermission,
  requireTripReadAccess,
} from '../../src/lib/permissions';
import { requireAccountUser } from '../../src/lib/account-user';
import { onRequestGet as myTrips } from '../../src/routes/handlers/my-trips';
import { onRequestPost as downscope } from '../../src/routes/handlers/oauth/downscope';
import type { AuthData, TripRange } from '../../src/env';

const OWNER = 'delegated-owner@test.com';
const VIEWER = 'delegated-viewer@test.com';
const TRIP_A = 'delegated-trip-a';
const TRIP_B = 'delegated-trip-b';
const TRIP_V = 'delegated-trip-viewer';

let db: D1Database;

function delegated(
  email: string,
  scopes: string[],
  tripRange: TripRange = { kind: 'all' },
  extra: Partial<AuthData> = {},
): AuthData {
  return mockAuth({
    email,
    userId: userIdFor(email),
    scopes,
    delegated: { kind: 'access_token', credentialId: 'pat-test', tripRange },
    ...extra,
  });
}

async function setRole(tripId: string, email: string, role: string | null): Promise<void> {
  await db.prepare('DELETE FROM trip_permissions WHERE trip_id = ? AND user_id = ?').bind(tripId, userIdFor(email)).run();
  if (role) {
    await db.prepare('INSERT INTO trip_permissions (user_id, trip_id, role) VALUES (?, ?, ?)')
      .bind(userIdFor(email), tripId, role).run();
  }
}

beforeAll(async () => {
  db = await createTestDb();
  await seedTrip(db, { id: TRIP_A, owner: OWNER, published: 0 });
  await seedTrip(db, { id: TRIP_B, owner: OWNER, published: 0 });
  await seedTrip(db, { id: TRIP_V, owner: OWNER, published: 0 });
  await seedUser(db, VIEWER);
  await setRole(TRIP_V, VIEWER, 'viewer');
});

afterAll(async () => {
  await disposeMiniflare();
});

describe('行程範圍：指定行程', () => {
  it('指定行程 A 的委派憑證，碰不到範圍外的行程 B（即使使用者是 B 的 owner）', async () => {
    const auth = delegated(OWNER, ['trips:write'], { kind: 'selected', tripIds: [TRIP_A] });
    expect(await hasWritePermission(db, auth, TRIP_A)).toBe(true);
    expect(await hasWritePermission(db, auth, TRIP_B)).toBe(false);
    expect(await hasPermission(db, auth, TRIP_B)).toBe(false);
    await expect(requireTripReadAccess(db, auth, TRIP_B)).rejects.toMatchObject({ code: 'PERM_DENIED' });
  });
});

describe('存取範圍：委派憑證不套 restrictTrip／第一方 client 豁免', () => {
  it('帶 trips:read 卻嘗試寫入 → 拒絕，即使同時指定了行程', async () => {
    const auth = delegated(OWNER, ['trips:read'], { kind: 'selected', tripIds: [TRIP_A] });
    expect(await hasPermission(db, auth, TRIP_A)).toBe(true);
    expect(await hasWritePermission(db, auth, TRIP_A)).toBe(false);
  });

  it('即使帶了 restrictTrip 或被標成第一方 client，委派憑證仍要檢查存取範圍', async () => {
    const restricted = delegated(OWNER, ['trips:read'], { kind: 'selected', tripIds: [TRIP_A] }, { restrictTrip: TRIP_A });
    expect(await hasWritePermission(db, restricted, TRIP_A)).toBe(false);
    const firstParty = delegated(OWNER, ['trips:read'], { kind: 'all' }, { isFirstPartyClient: true });
    expect(await hasWritePermission(db, firstParty, TRIP_A)).toBe(false);
  });
});

describe('與成員角色取交集', () => {
  it('存取範圍含 trips:write、trips:manage，但使用者在該行程是 viewer → 只能讀', async () => {
    const auth = delegated(VIEWER, ['trips:write', 'trips:manage'], { kind: 'selected', tripIds: [TRIP_V] });
    expect(await hasPermission(db, auth, TRIP_V)).toBe(true);
    await expect(requireTripReadAccess(db, auth, TRIP_V)).resolves.toMatchObject({ isMember: true });
    expect(await hasWritePermission(db, auth, TRIP_V)).toBe(false);
  });

  it('指定行程 A，使用者被移出 A 後無法存取；被邀回後自動恢復', async () => {
    const MEMBER = 'delegated-member@test.com';
    await seedUser(db, MEMBER);
    await setRole(TRIP_A, MEMBER, 'member');
    const auth = delegated(MEMBER, ['trips:write'], { kind: 'selected', tripIds: [TRIP_A] });
    expect(await hasWritePermission(db, auth, TRIP_A)).toBe(true);

    await setRole(TRIP_A, MEMBER, null);
    expect(await hasPermission(db, auth, TRIP_A)).toBe(false);
    expect(await hasWritePermission(db, auth, TRIP_A)).toBe(false);
    await expect(requireTripReadAccess(db, auth, TRIP_A)).rejects.toMatchObject({ code: 'PERM_DENIED' });

    await setRole(TRIP_A, MEMBER, 'member');
    expect(await hasPermission(db, auth, TRIP_A)).toBe(true);
    expect(await hasWritePermission(db, auth, TRIP_A)).toBe(true);
  });

  it('「全部行程」每次請求即時判定，含之後新建或加入的行程', async () => {
    const auth = delegated(OWNER, ['trips:read'], { kind: 'all' });
    const LATER = 'delegated-trip-later';
    expect(await hasPermission(db, auth, LATER)).toBe(false);
    await seedTrip(db, { id: LATER, owner: OWNER, published: 0 });
    expect(await hasPermission(db, auth, LATER)).toBe(true);

    const joiner = delegated(VIEWER, ['trips:read'], { kind: 'all' });
    expect(await hasPermission(db, joiner, TRIP_B)).toBe(false);
    await setRole(TRIP_B, VIEWER, 'viewer');
    expect(await hasPermission(db, joiner, TRIP_B)).toBe(true);
  });
});

describe('fail closed', () => {
  it('存取範圍為空（或缺少）時一律拒絕，連公開行程也不透過委派憑證讀', async () => {
    const PUB = 'delegated-trip-pub';
    await seedTrip(db, { id: PUB, owner: OWNER, published: 1 });
    for (const scopes of [[], undefined]) {
      const auth = delegated(OWNER, [], { kind: 'all' }, { scopes });
      expect(await hasPermission(db, auth, TRIP_A)).toBe(false);
      expect(await hasWritePermission(db, auth, TRIP_A)).toBe(false);
      await expect(requireTripReadAccess(db, auth, TRIP_A)).rejects.toMatchObject({ code: 'PERM_DENIED' });
      await expect(requireTripReadAccess(db, auth, PUB)).rejects.toMatchObject({ code: 'PERM_DENIED' });
    }
  });

  it('範圍外的公開行程也不透過委派憑證讀', async () => {
    const auth = delegated(OWNER, ['trips:read'], { kind: 'selected', tripIds: [TRIP_A] });
    await expect(requireTripReadAccess(db, auth, 'delegated-trip-pub')).rejects.toMatchObject({ code: 'PERM_DENIED' });
  });
});

describe('帳號層級與擁有者層級操作', () => {
  it('帳號層級操作不在任何存取範圍內：委派憑證一律拒絕', async () => {
    const auth = delegated(OWNER, ['trips:read', 'trips:write', 'trips:delete', 'trips:manage', 'favorites:write']);
    await expect(requireAccountUser({ data: { auth }, env: mockEnv(db) })).rejects.toMatchObject({ code: 'PERM_DENIED' });
  });

  it('assertNotTripRestricted（帳號層級守衛）對委派憑證一律拒絕，不論存取範圍', () => {
    const auth = delegated(OWNER, ['trips:manage', 'trips:delete', 'favorites:write']);
    expect(() => assertNotTripRestricted(auth)).toThrow(expect.objectContaining({ code: 'PERM_DENIED' }));
  });

  it('assertDelegatedScopeAllowed：委派憑證依存取範圍＋行程範圍放行（#110）', () => {
    const ok = delegated(OWNER, ['trips:manage'], { kind: 'selected', tripIds: [TRIP_A] });
    expect(() => assertDelegatedScopeAllowed(ok, 'trips:manage', TRIP_A)).not.toThrow();
    expect(() => assertDelegatedScopeAllowed(ok, 'trips:manage', TRIP_B)).toThrow(expect.objectContaining({ code: 'PERM_DENIED' }));
    expect(() => assertDelegatedScopeAllowed(ok, 'trips:delete', TRIP_A)).toThrow(expect.objectContaining({ code: 'PERM_DENIED' }));
    // trips:write 不隱含 trips:delete／trips:manage
    expect(() => assertDelegatedScopeAllowed(delegated(OWNER, ['trips:write']), 'trips:delete', TRIP_A)).toThrow();
    // favorites:write 隱含 favorites:read
    expect(() => assertDelegatedScopeAllowed(delegated(OWNER, ['favorites:write']), 'favorites:read')).not.toThrow();
  });

  it('assertDelegatedScopeAllowed：自家受限 token 一律拒絕、第一方 session 放行（行為不變）', () => {
    const session = mockAuth({ email: OWNER, userId: userIdFor(OWNER) });
    expect(() => assertDelegatedScopeAllowed(session, 'trips:delete', TRIP_A)).not.toThrow();
    expect(() => assertDelegatedScopeAllowed({ ...session, scopes: [], restrictTrip: TRIP_A }, 'trips:delete', TRIP_A)).toThrow(expect.objectContaining({ code: 'PERM_DENIED' }));
  });

  it('委派憑證不能換發受限 token（否則會拿到繞過存取範圍的 restrictTrip）', async () => {
    const auth = delegated(OWNER, ['trips:write'], { kind: 'selected', tripIds: [TRIP_A] });
    const request = new Request('https://x.com/api/oauth/downscope', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ trip_id: TRIP_A }),
    });
    const call = downscope({ data: { auth }, env: mockEnv(db), request } as unknown as Parameters<typeof downscope>[0]);
    await expect(call).rejects.toMatchObject({ code: 'PERM_DENIED' });
  });

  it('第一方 session 與自家受限 token 的帳號／擁有者守衛行為不變', async () => {
    const session = mockAuth({ email: OWNER, userId: userIdFor(OWNER) });
    expect(() => assertNotTripRestricted(session)).not.toThrow();
    await expect(requireAccountUser({ data: { auth: session }, env: mockEnv(db) })).resolves.toMatchObject({ uid: userIdFor(OWNER) });
    expect(() => assertNotTripRestricted({ ...session, scopes: [], restrictTrip: TRIP_A })).toThrow();
  });
});

describe('我的行程列表（GET /api/my-trips）', () => {
  const list = async (auth: AuthData): Promise<string[]> => {
    const request = new Request('https://x.com/api/my-trips');
    const res = await myTrips({ data: { auth }, env: mockEnv(db), request } as unknown as Parameters<typeof myTrips>[0]);
    const rows = (await res.json()) as Array<{ tripId: string }>;
    return rows.map((r) => r.tripId).sort();
  };

  it('指定行程的委派憑證只列出範圍內、且使用者仍是成員的行程', async () => {
    const auth = delegated(OWNER, ['trips:read'], { kind: 'selected', tripIds: [TRIP_A, 'not-a-member-trip'] });
    expect(await list(auth)).toEqual([TRIP_A]);
  });

  it('「全部行程」列出當下所有成員行程', async () => {
    const auth = delegated(VIEWER, ['trips:read'], { kind: 'all' });
    expect(await list(auth)).toEqual([TRIP_B, TRIP_V].sort());
  });

  it('沒有 trips:read 的委派憑證列不到任何行程', async () => {
    expect(await list(delegated(OWNER, ['favorites:read']))).toEqual([]);
    expect(await list(delegated(OWNER, []))).toEqual([]);
  });
});
