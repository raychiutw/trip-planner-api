import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createTestDb, disposeMiniflare } from './setup';
import { mockAuth, mockServiceAuth, seedTrip, seedUser, userIdFor } from './helpers';
import { requireTripMemberRead } from '../../src/lib/permissions';
import type { AuthData, TripRange } from '../../src/env';

const OWNER = 'member-read-owner@test.com';
const MEMBER = 'member-read-member@test.com';
const VIEWER = 'member-read-viewer@test.com';
const STRANGER = 'member-read-stranger@test.com';
const PUB = 'member-read-pub';
const PRIV = 'member-read-priv';

let db: D1Database;

const user = (email: string, extra: Partial<AuthData> = {}): AuthData => mockAuth({ email, userId: userIdFor(email), ...extra });

const delegated = (email: string, scopes: string[], tripRange: TripRange = { kind: 'all' }): AuthData =>
  user(email, { scopes, delegated: { kind: 'access_token', credentialId: 'pat-member-read', tripRange } });

beforeAll(async () => {
  db = await createTestDb();
  await seedTrip(db, { id: PUB, owner: OWNER, published: 1 });
  await seedTrip(db, { id: PRIV, owner: OWNER, published: 0 });
  for (const email of [MEMBER, VIEWER, STRANGER]) await seedUser(db, email);
  for (const trip of [PUB, PRIV]) {
    await db.prepare('INSERT INTO trip_permissions (user_id, trip_id, role) VALUES (?, ?, ?)').bind(userIdFor(MEMBER), trip, 'member').run();
    await db.prepare('INSERT INTO trip_permissions (user_id, trip_id, role) VALUES (?, ?, ?)').bind(userIdFor(VIEWER), trip, 'viewer').run();
  }
});

afterAll(async () => {
  await disposeMiniflare();
});

describe('requireTripMemberRead', () => {
  it('owner、member 可讀可寫，viewer 只讀', async () => {
    for (const trip of [PUB, PRIV]) {
      await expect(requireTripMemberRead(db, user(OWNER), trip)).resolves.toEqual({ role: 'owner', canWrite: true });
      await expect(requireTripMemberRead(db, user(MEMBER), trip)).resolves.toEqual({ role: 'member', canWrite: true });
      await expect(requireTripMemberRead(db, user(VIEWER), trip)).resolves.toEqual({ role: 'viewer', canWrite: false });
    }
  });

  it('已發布行程的非成員與匿名讀者一律拒絕', async () => {
    await expect(requireTripMemberRead(db, user(STRANGER), PUB)).rejects.toMatchObject({ code: 'PERM_DENIED' });
    await expect(requireTripMemberRead(db, null, PUB)).rejects.toMatchObject({ code: 'PERM_DENIED' });
    await expect(requireTripMemberRead(db, null, PRIV)).rejects.toMatchObject({ code: 'PERM_DENIED' });
  });

  it('service token 不靠成員身分讀行程', async () => {
    await expect(requireTripMemberRead(db, mockServiceAuth(), PUB)).rejects.toMatchObject({ code: 'PERM_DENIED' });
  });

  it('行程不存在 → DATA_NOT_FOUND', async () => {
    await expect(requireTripMemberRead(db, user(OWNER), 'member-read-missing')).rejects.toMatchObject({ code: 'DATA_NOT_FOUND' });
  });

  it('自家受限 token 只能讀它綁定的行程', async () => {
    await expect(requireTripMemberRead(db, user(OWNER, { scopes: [], restrictTrip: PRIV }), PRIV)).resolves.toMatchObject({ role: 'owner' });
    await expect(requireTripMemberRead(db, user(OWNER, { scopes: [], restrictTrip: PRIV }), PUB)).rejects.toMatchObject({ code: 'PERM_DENIED' });
  });

  it('委派憑證：要 trips:read 與行程範圍，能不能寫再看 trips:write 與成員角色', async () => {
    await expect(requireTripMemberRead(db, delegated(OWNER, ['trips:read']), PRIV)).resolves.toEqual({ role: 'owner', canWrite: false });
    await expect(requireTripMemberRead(db, delegated(OWNER, ['trips:write']), PRIV)).resolves.toEqual({ role: 'owner', canWrite: true });
    await expect(requireTripMemberRead(db, delegated(VIEWER, ['trips:write']), PRIV)).resolves.toEqual({ role: 'viewer', canWrite: false });
    await expect(requireTripMemberRead(db, delegated(OWNER, []), PRIV)).rejects.toMatchObject({ code: 'PERM_DENIED' });
    await expect(requireTripMemberRead(db, delegated(OWNER, ['trips:manage']), PRIV)).rejects.toMatchObject({ code: 'PERM_DENIED' });
    await expect(requireTripMemberRead(db, delegated(OWNER, ['trips:read'], { kind: 'selected', tripIds: [PUB] }), PRIV)).rejects.toMatchObject({ code: 'PERM_DENIED' });
  });

  it('非成員的委派憑證讀不到已發布行程', async () => {
    await expect(requireTripMemberRead(db, delegated(STRANGER, ['trips:read']), PUB)).rejects.toMatchObject({ code: 'PERM_DENIED' });
  });

  it('第三方 OAuth token 沒有 trips:read 一律拒絕', async () => {
    await expect(requireTripMemberRead(db, user(OWNER, { scopes: ['openid'] }), PRIV)).rejects.toMatchObject({ code: 'PERM_DENIED' });
  });
});
