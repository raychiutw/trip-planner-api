import { AppError } from '../errors';
import type { AuthData } from '../env';
import { botSourceFromAuth, presentBotSource, type BotSource, type BotSourceColumns } from './bot-source';
import { isSupportedCurrency } from './currencies';
import { loadSettingsRow, presentSettings } from './expense-settings';
import {
  DEFAULT_MEMBER_NAME,
  EXPENSE_CATEGORIES,
  EXPENSE_ID_PATTERN,
  MEMBER_NAME_MAX,
  NOTE_MAX,
  TITLE_MAX,
  type ExpenseInvalidReason,
} from './expense-ledger-rules';
import { validateExpense, validateRepayment, type Split, type SplitMethod } from './split-core';

const MEMBER_ID_NAMESPACE = '6f1b8a52-3c1d-5e0a-9b7e-2d4c8f9a1e30';
const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";

export async function uuidV5(namespace: string, name: string): Promise<string> {
  const ns = namespace.replace(/-/g, '');
  const nsBytes = new Uint8Array(16);
  for (let i = 0; i < 16; i++) nsBytes[i] = parseInt(ns.slice(i * 2, i * 2 + 2), 16);
  const nameBytes = new TextEncoder().encode(name);
  const input = new Uint8Array(16 + nameBytes.length);
  input.set(nsBytes);
  input.set(nameBytes, 16);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-1', input)).slice(0, 16);
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = [...hash].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function derivedMemberId(tripId: string, userId: string): Promise<string> {
  return uuidV5(MEMBER_ID_NAMESPACE, `${tripId}:${userId}`);
}

export interface MemberView {
  id: string;
  name: string;
  userId: string | null;
  defaultIncluded: boolean;
  defaultShares: number;
  sortOrder: number;
  version: number;
  createdByBot: BotSource | null;
  updatedByBot: BotSource | null;
}

interface MemberRow extends BotSourceColumns {
  id: string;
  trip_id: string;
  name: string;
  user_id: string | null;
  default_included: number;
  default_shares: number;
  sort_order: number;
  deleted_at: string | null;
  version: number;
}

interface TripUser {
  user_id: string;
  display_name: string | null;
  email: string | null;
}

interface MemberState {
  live: MemberView[];
  stored: Map<string, MemberRow>;
  derived: Map<string, MemberView>;
  tripUserIds: Set<string>;
}

function invalid(message: string): never {
  throw new AppError('DATA_VALIDATION', message);
}

function ruleBroken(reason: ExpenseInvalidReason, detail?: string): never {
  throw new AppError('DATA_VALIDATION', detail ?? reason, { reason });
}

export function assertEntityId(id: string): void {
  if (!EXPENSE_ID_PATTERN.test(id)) invalid('id 必須是小寫、含連字號的 UUID');
}

function viewOf(row: MemberRow, tripUserIds: Set<string>): MemberView {
  return {
    id: row.id,
    name: row.name,
    userId: row.user_id !== null && tripUserIds.has(row.user_id) ? row.user_id : null,
    defaultIncluded: row.default_included === 1,
    defaultShares: row.default_shares,
    sortOrder: row.sort_order,
    version: row.version,
    ...presentBotSource(row),
  };
}

/** 自動帶入的成員名稱：顯示名稱 → email @ 之前的部分（只露前半段，不露完整 email）→「旅伴」。 */
function defaultMemberName(user: TripUser): string {
  const local = user.email?.split('@')[0]?.trim().slice(0, MEMBER_NAME_MAX);
  return user.display_name?.trim() || local || DEFAULT_MEMBER_NAME;
}

async function loadMemberState(db: D1Database, tripId: string): Promise<MemberState> {
  const [storedRes, usersRes] = await Promise.all([
    db.prepare('SELECT * FROM trip_expense_members WHERE trip_id = ?').bind(tripId).all<MemberRow>(),
    db.prepare(
      `SELECT tp.user_id, u.display_name, u.email
       FROM trip_permissions tp JOIN users u ON u.id = tp.user_id
       WHERE tp.trip_id = ?
       ORDER BY CASE tp.role WHEN 'owner' THEN 0 ELSE 1 END, tp.id`,
    ).bind(tripId).all<TripUser>(),
  ]);
  const tripUsers = usersRes.results ?? [];
  const tripUserIds = new Set(tripUsers.map((u) => u.user_id));
  const stored = new Map((storedRes.results ?? []).map((r) => [r.id, r]));
  const live = [...stored.values()].filter((r) => r.deleted_at === null).map((r) => viewOf(r, tripUserIds));
  const mapped = new Set([...stored.values()].filter((r) => r.deleted_at === null && r.user_id !== null).map((r) => r.user_id));
  const derived = new Map<string, MemberView>();
  for (const [index, user] of tripUsers.entries()) {
    const id = await derivedMemberId(tripId, user.user_id);
    if (stored.has(id) || mapped.has(user.user_id)) continue;
    const view = {
      id,
      name: defaultMemberName(user),
      userId: user.user_id,
      defaultIncluded: true,
      defaultShares: 1,
      sortOrder: index,
      version: 0,
      createdByBot: null,
      updatedByBot: null,
    };
    derived.set(id, view);
    live.push(view);
  }
  live.sort((a, b) => a.sortOrder - b.sortOrder || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { live, stored, derived, tripUserIds };
}

interface ExpenseRow extends BotSourceColumns {
  id: string;
  trip_id: string;
  currency: string;
  amount: number;
  payer_id: string;
  split_method: SplitMethod;
  splits: string;
  title: string | null;
  date: string | null;
  category: string | null;
  note: string | null;
  created_by: string | null;
  updated_by: string | null;
  version: number;
  created_at: string;
  updated_at: string;
}

function presentExpense(row: ExpenseRow) {
  return {
    id: row.id,
    currency: row.currency,
    amount: row.amount,
    payerId: row.payer_id,
    splitMethod: row.split_method,
    splits: JSON.parse(row.splits) as Split[],
    title: row.title,
    date: row.date,
    category: row.category,
    note: row.note,
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    ...presentBotSource(row),
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

interface RepaymentRow extends BotSourceColumns {
  id: string;
  trip_id: string;
  currency: string;
  amount: number;
  from_id: string;
  to_id: string;
  date: string | null;
  note: string | null;
  created_by: string | null;
  updated_by: string | null;
  version: number;
  created_at: string;
  updated_at: string;
}

function presentRepayment(row: RepaymentRow) {
  return {
    id: row.id,
    currency: row.currency,
    amount: row.amount,
    fromId: row.from_id,
    toId: row.to_id,
    date: row.date,
    note: row.note,
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    ...presentBotSource(row),
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function readLedger(db: D1Database, auth: AuthData, tripId: string, canWrite: boolean) {
  const [state, settingsRow, expensesRes, repaymentsRes] = await Promise.all([
    loadMemberState(db, tripId),
    loadSettingsRow(db, tripId),
    db.prepare('SELECT * FROM trip_expenses WHERE trip_id = ? ORDER BY date IS NULL, date, created_at, id').bind(tripId).all<ExpenseRow>(),
    db.prepare('SELECT * FROM trip_expense_repayments WHERE trip_id = ? ORDER BY date IS NULL, date, created_at, id').bind(tripId).all<RepaymentRow>(),
  ]);
  const me = state.live.find((m) => m.userId !== null && m.userId === auth.userId);
  return {
    tripId,
    settings: presentSettings(tripId, settingsRow),
    members: state.live,
    expenses: (expensesRes.results ?? []).map(presentExpense),
    repayments: (repaymentsRes.results ?? []).map(presentRepayment),
    myMemberId: me?.id ?? null,
    canWrite,
  };
}

type Body = Record<string, unknown>;

export function requireObjectBody(body: unknown): Body {
  if (!body || typeof body !== 'object' || Array.isArray(body)) invalid('body 必須是物件');
  return body as Body;
}

export function parseExpectedVersion(value: unknown, min: number): number {
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < min) invalid(`expectedVersion 必須是 ≥ ${min} 的整數`);
  return n;
}

interface MemberFields {
  name?: string;
  userId?: string | null;
  defaultIncluded?: boolean;
  defaultShares?: number;
  sortOrder?: number;
}

const MEMBER_FIELDS = ['name', 'userId', 'defaultIncluded', 'defaultShares', 'sortOrder'] as const;

function parseMemberFields(body: Body): MemberFields {
  const out: MemberFields = {};
  if ('name' in body) {
    if (typeof body.name !== 'string') invalid('name 必須是字串');
    const name = body.name.trim();
    if (name.length < 1 || name.length > MEMBER_NAME_MAX) invalid(`name 去掉前後空白後必須是 1～${MEMBER_NAME_MAX} 字`);
    out.name = name;
  }
  if ('userId' in body) {
    if (body.userId !== null && typeof body.userId !== 'string') invalid('userId 必須是字串或 null');
    out.userId = body.userId as string | null;
  }
  if ('defaultIncluded' in body) {
    if (typeof body.defaultIncluded !== 'boolean') invalid('defaultIncluded 必須是布林值');
    out.defaultIncluded = body.defaultIncluded;
  }
  if ('defaultShares' in body) {
    if (!Number.isSafeInteger(body.defaultShares) || (body.defaultShares as number) < 1) invalid('defaultShares 必須是正整數');
    out.defaultShares = body.defaultShares as number;
  }
  if ('sortOrder' in body) {
    if (!Number.isSafeInteger(body.sortOrder)) invalid('sortOrder 必須是整數');
    out.sortOrder = body.sortOrder as number;
  }
  return out;
}

function assertUserAssignable(state: MemberState, userId: string, selfId: string): void {
  if (!state.tripUserIds.has(userId)) ruleBroken('USER_NOT_TRIP_MEMBER', 'userId 不是這趟行程的成員');
  for (const row of state.stored.values()) {
    if (row.deleted_at === null && row.user_id === userId && row.id !== selfId) throw new AppError('EXPENSE_MEMBER_USER_TAKEN');
  }
}

function assertNotBotUserLink(auth: AuthData, rawBody: unknown): void {
  if (auth.delegated && rawBody !== null && typeof rawBody === 'object' && 'userId' in rawBody) {
    throw new AppError('PERM_DENIED', 'Bot 不能對應或取消對應分帳成員的帳號');
  }
}

function staleMember(current: MemberView): never {
  throw new AppError('STALE_ENTRY', `current version ${current.version}`, { current });
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Error && /UNIQUE/i.test(err.message);
}

async function storedMemberOwner(db: D1Database, id: string): Promise<{ trip_id: string; deleted_at: string | null } | null> {
  return db.prepare('SELECT trip_id, deleted_at FROM trip_expense_members WHERE id = ?').bind(id).first();
}

function findLiveMember(state: MemberState, id: string): MemberView {
  const view = state.live.find((m) => m.id === id);
  if (!view) throw new AppError('DATA_NOT_FOUND');
  return view;
}

function insertMemberStmt(db: D1Database, tripId: string, view: MemberView, auth: AuthData, deleted = false): D1PreparedStatement {
  const actor = auth.userId ?? null;
  const bot = botSourceFromAuth(auth);
  return db.prepare(
    `INSERT INTO trip_expense_members
       (id, trip_id, name, user_id, default_included, default_shares, sort_order, deleted_at,
        created_by, updated_by, created_by_bot_name, created_by_credential_id, updated_by_bot_name, updated_by_credential_id, version)
     VALUES (?, ?, ?, ?, ?, ?, ?, ${deleted ? NOW : 'NULL'}, ?, ?, ?, ?, ?, ?, 1)
     ON CONFLICT(id) DO NOTHING RETURNING *`,
  ).bind(
    view.id, tripId, view.name, deleted ? null : view.userId, view.defaultIncluded ? 1 : 0, view.defaultShares, view.sortOrder,
    actor, actor, bot?.name ?? null, bot?.credentialId ?? null, bot?.name ?? null, bot?.credentialId ?? null,
  );
}

export interface WriteResult<T> {
  status: 200 | 201;
  body: T;
}

export async function createMember(db: D1Database, auth: AuthData, tripId: string, id: string, rawBody: unknown): Promise<WriteResult<MemberView>> {
  assertEntityId(id);
  assertNotBotUserLink(auth, rawBody);
  const owner = await storedMemberOwner(db, id);
  if (owner && (owner.trip_id !== tripId || owner.deleted_at !== null)) throw new AppError('DATA_NOT_FOUND');
  const state = await loadMemberState(db, tripId);
  const existing = state.live.find((m) => m.id === id);
  if (existing) return { status: 200, body: existing };

  const fields = parseMemberFields(requireObjectBody(rawBody));
  if (fields.name === undefined) invalid('name 必填');
  const userId = fields.userId ?? null;
  if (userId !== null) assertUserAssignable(state, userId, id);
  const view: MemberView = {
    id,
    name: fields.name,
    userId,
    defaultIncluded: fields.defaultIncluded ?? true,
    defaultShares: fields.defaultShares ?? 1,
    sortOrder: fields.sortOrder ?? state.live.reduce((max, m) => Math.max(max, m.sortOrder + 1), 0),
    version: 1,
    createdByBot: null,
    updatedByBot: null,
  };
  let row: MemberRow | null;
  try {
    row = await insertMemberStmt(db, tripId, view, auth).first<MemberRow>();
  } catch (err) {
    if (isUniqueViolation(err)) throw new AppError('EXPENSE_MEMBER_USER_TAKEN');
    throw err;
  }
  if (!row) return createMember(db, auth, tripId, id, rawBody);
  return { status: 201, body: viewOf(row, state.tripUserIds) };
}

export async function patchMember(db: D1Database, auth: AuthData, tripId: string, id: string, rawBody: unknown): Promise<MemberView> {
  assertEntityId(id);
  assertNotBotUserLink(auth, rawBody);
  const body = requireObjectBody(rawBody);
  const expectedVersion = parseExpectedVersion(body.expectedVersion, 0);
  const fields = parseMemberFields(body);
  if (!MEMBER_FIELDS.some((f) => f in body)) invalid('沒有可修改的欄位');
  const state = await loadMemberState(db, tripId);
  const current = findLiveMember(state, id);
  if (current.version !== expectedVersion) staleMember(current);
  if (fields.userId !== undefined && fields.userId !== null) assertUserAssignable(state, fields.userId, id);

  const actor = auth.userId ?? null;
  const bot = botSourceFromAuth(auth);
  const next: MemberView = { ...current, ...fields, version: current.version + 1 };
  let row: MemberRow | null;
  try {
    if (state.derived.has(id)) {
      row = await insertMemberStmt(db, tripId, next, auth).first<MemberRow>();
    } else {
      const storedUserId = state.stored.get(id)!.user_id;
      row = await db.prepare(
        `UPDATE trip_expense_members
         SET name = ?, user_id = ?, default_included = ?, default_shares = ?, sort_order = ?,
             updated_by = ?, updated_by_bot_name = ?, updated_by_credential_id = ?, version = version + 1, updated_at = ${NOW}
         WHERE id = ? AND trip_id = ? AND version = ? AND deleted_at IS NULL RETURNING *`,
      ).bind(
        next.name, fields.userId !== undefined ? fields.userId : storedUserId, next.defaultIncluded ? 1 : 0, next.defaultShares, next.sortOrder,
        actor, bot?.name ?? null, bot?.credentialId ?? null, id, tripId, expectedVersion,
      ).first<MemberRow>();
    }
  } catch (err) {
    if (isUniqueViolation(err)) throw new AppError('EXPENSE_MEMBER_USER_TAKEN');
    throw err;
  }
  if (!row) {
    const fresh = await loadMemberState(db, tripId);
    staleMember(findLiveMember(fresh, id));
  }
  return viewOf(row, state.tripUserIds);
}

async function memberInUse(db: D1Database, tripId: string, id: string): Promise<boolean> {
  const row = await db.prepare(
    `SELECT 1 FROM trip_expenses e
     WHERE e.trip_id = ? AND (e.payer_id = ? OR EXISTS (SELECT 1 FROM json_each(e.splits) j WHERE json_extract(j.value, '$.memberId') = ?))
     UNION ALL
     SELECT 1 FROM trip_expense_repayments r WHERE r.trip_id = ? AND (r.from_id = ? OR r.to_id = ?)
     LIMIT 1`,
  ).bind(tripId, id, id, tripId, id, id).first();
  return !!row;
}

export async function currenciesInUse(db: D1Database, tripId: string): Promise<Set<string>> {
  const res = await db.prepare(
    `SELECT currency FROM trip_expenses WHERE trip_id = ?
     UNION
     SELECT currency FROM trip_expense_repayments WHERE trip_id = ?`,
  ).bind(tripId, tripId).all<{ currency: string }>();
  return new Set((res.results ?? []).map((r) => r.currency));
}

export async function deleteMember(db: D1Database, auth: AuthData, tripId: string, id: string, expected: unknown): Promise<{ id: string; deleted: true }> {
  assertEntityId(id);
  const expectedVersion = parseExpectedVersion(expected, 0);
  const state = await loadMemberState(db, tripId);
  const current = findLiveMember(state, id);
  if (current.version !== expectedVersion) staleMember(current);
  if (await memberInUse(db, tripId, id)) throw new AppError('EXPENSE_MEMBER_IN_USE');
  const actor = auth.userId ?? null;
  const bot = botSourceFromAuth(auth);
  const row = state.derived.has(id)
    ? await insertMemberStmt(db, tripId, current, auth, true).first<MemberRow>()
    : await db.prepare(
      `UPDATE trip_expense_members
       SET deleted_at = ${NOW}, user_id = NULL, updated_by = ?, updated_by_bot_name = ?, updated_by_credential_id = ?,
           version = version + 1, updated_at = ${NOW}
       WHERE id = ? AND trip_id = ? AND version = ? AND deleted_at IS NULL RETURNING *`,
    ).bind(actor, bot?.name ?? null, bot?.credentialId ?? null, id, tripId, expectedVersion).first<MemberRow>();
  if (!row) {
    const fresh = await loadMemberState(db, tripId);
    staleMember(findLiveMember(fresh, id));
  }
  return { id, deleted: true };
}

interface ExpenseFields {
  currency?: string;
  amount?: number;
  payerId?: string;
  splitMethod?: string;
  splits?: Split[];
  title?: string | null;
  date?: string | null;
  category?: string | null;
  note?: string | null;
}

const EXPENSE_FIELDS = ['currency', 'amount', 'payerId', 'splitMethod', 'splits', 'title', 'date', 'category', 'note'] as const;
const REQUIRED_EXPENSE_FIELDS = ['currency', 'amount', 'payerId', 'splitMethod', 'splits', 'date'] as const;

function isRealDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function optionalText(body: Body, field: 'title' | 'note', max: number): string | null {
  const v = body[field];
  if (v === null) return null;
  if (typeof v !== 'string') invalid(`${field} 必須是字串或 null`);
  const text = v.trim();
  if (text.length > max) invalid(`${field} 最多 ${max} 字`);
  return text === '' ? null : text;
}

function parseExpenseFields(body: Body): ExpenseFields {
  const out: ExpenseFields = {};
  if ('currency' in body) {
    if (!isSupportedCurrency(body.currency)) invalid('currency 不在幣別清單內');
    out.currency = body.currency;
  }
  if ('amount' in body) {
    if (typeof body.amount !== 'number') invalid('amount 必須是數字（最小單位整數）');
    out.amount = body.amount;
  }
  if ('payerId' in body) {
    if (typeof body.payerId !== 'string') invalid('payerId 必須是字串');
    out.payerId = body.payerId;
  }
  if ('splitMethod' in body) {
    if (typeof body.splitMethod !== 'string') invalid('splitMethod 必須是字串');
    out.splitMethod = body.splitMethod;
  }
  if ('splits' in body) {
    if (!Array.isArray(body.splits)) invalid('splits 必須是陣列');
    out.splits = body.splits.map((s: unknown) => {
      if (!s || typeof s !== 'object' || Array.isArray(s)) invalid('splits 的每一項必須是物件');
      const { memberId, value } = s as Record<string, unknown>;
      if (typeof memberId !== 'string') invalid('splits[].memberId 必須是字串');
      if (value !== undefined && value !== null && typeof value !== 'number') invalid('splits[].value 必須是數字');
      return value === undefined || value === null ? { memberId } : { memberId, value };
    });
  }
  if ('title' in body) out.title = optionalText(body, 'title', TITLE_MAX);
  if ('note' in body) out.note = optionalText(body, 'note', NOTE_MAX);
  if ('date' in body) {
    // 日期必填（2026-12-20 owner 決定，和還款一致）：新增必帶，修改也不能清成 null。
    if (typeof body.date !== 'string' || !isRealDate(body.date)) invalid('date 必填，格式 YYYY-MM-DD');
    out.date = body.date;
  }
  if ('category' in body) {
    if (body.category !== null && !(EXPENSE_CATEGORIES as readonly unknown[]).includes(body.category)) invalid(`category 必須是 ${EXPENSE_CATEGORIES.join('、')} 之一或 null`);
    out.category = body.category as string | null;
  }
  return out;
}

type FullExpense = Required<ExpenseFields>;

async function checkExpenseRules(db: D1Database, tripId: string, id: string, expense: FullExpense, state: MemberState): Promise<Split[]> {
  const settings = presentSettings(tripId, await loadSettingsRow(db, tripId));
  const splits = expense.splitMethod === 'equal' ? expense.splits.map((s) => ({ memberId: s.memberId })) : expense.splits;
  const error = validateExpense(
    { id, currency: expense.currency, amount: expense.amount, payerId: expense.payerId, splitMethod: expense.splitMethod as SplitMethod, splits },
    { memberIds: state.live.map((m) => m.id), allowedCurrencies: [settings.homeCurrency, ...settings.travelCurrencies] },
  );
  if (error) ruleBroken(error);
  return splits;
}

function materializeReferenced(db: D1Database, tripId: string, state: MemberState, memberIds: string[], auth: AuthData): D1PreparedStatement[] {
  return [...new Set(memberIds)].flatMap((memberId) => {
    const view = state.derived.get(memberId);
    return view ? [insertMemberStmt(db, tripId, view, auth)] : [];
  });
}

const expenseMemberIds = (expense: FullExpense) => [expense.payerId, ...expense.splits.map((s) => s.memberId)];

interface VersionedRow {
  trip_id: string;
  version: number;
}

interface VersionedRecords<Row, View> {
  loadInTrip(db: D1Database, tripId: string, id: string): Promise<Row>;
  stale(row: Row): never;
  existing(db: D1Database, tripId: string, id: string): Promise<WriteResult<View> | null>;
  remove(db: D1Database, tripId: string, id: string, expected: unknown): Promise<{ id: string; deleted: true }>;
}

function versionedRecords<Row extends VersionedRow, View>(table: 'trip_expenses' | 'trip_expense_repayments', present: (row: Row) => View): VersionedRecords<Row, View> {
  const loadRow = (db: D1Database, id: string) => db.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(id).first<Row>();

  async function loadInTrip(db: D1Database, tripId: string, id: string): Promise<Row> {
    const row = await loadRow(db, id);
    if (!row || row.trip_id !== tripId) throw new AppError('DATA_NOT_FOUND');
    return row;
  }

  function stale(row: Row): never {
    throw new AppError('STALE_ENTRY', `current version ${row.version}`, { current: present(row) });
  }

  async function existing(db: D1Database, tripId: string, id: string): Promise<WriteResult<View> | null> {
    const row = await loadRow(db, id);
    if (!row) return null;
    if (row.trip_id !== tripId) throw new AppError('DATA_NOT_FOUND');
    return { status: 200, body: present(row) };
  }

  async function remove(db: D1Database, tripId: string, id: string, expected: unknown): Promise<{ id: string; deleted: true }> {
    assertEntityId(id);
    const expectedVersion = parseExpectedVersion(expected, 1);
    const current = await loadInTrip(db, tripId, id);
    if (current.version !== expectedVersion) stale(current);
    const res = await db.prepare(`DELETE FROM ${table} WHERE id = ? AND trip_id = ? AND version = ?`).bind(id, tripId, expectedVersion).run();
    if (!res.meta?.changes) stale(await loadInTrip(db, tripId, id));
    return { id, deleted: true };
  }

  return { loadInTrip, stale, existing, remove };
}

export type ExpenseView = ReturnType<typeof presentExpense>;

const expenseRecords: VersionedRecords<ExpenseRow, ExpenseView> = versionedRecords('trip_expenses', presentExpense);

export async function createExpense(db: D1Database, auth: AuthData, tripId: string, id: string, rawBody: unknown): Promise<WriteResult<ExpenseView>> {
  assertEntityId(id);
  const existing = await expenseRecords.existing(db, tripId, id);
  if (existing) return existing;
  const body = requireObjectBody(rawBody);
  for (const f of REQUIRED_EXPENSE_FIELDS) if (!(f in body)) invalid(`${f} 必填`);
  const fields = parseExpenseFields(body);
  const expense: FullExpense = { title: null, date: null, category: null, note: null, ...fields } as FullExpense;
  const state = await loadMemberState(db, tripId);
  const splits = await checkExpenseRules(db, tripId, id, expense, state);

  const actor = auth.userId ?? null;
  const bot = botSourceFromAuth(auth);
  const results = await db.batch([
    ...materializeReferenced(db, tripId, state, expenseMemberIds(expense), auth),
    db.prepare(
      `INSERT INTO trip_expenses
         (id, trip_id, currency, amount, payer_id, split_method, splits, title, date, category, note,
          created_by, updated_by, created_by_bot_name, created_by_credential_id, updated_by_bot_name, updated_by_credential_id, version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
       ON CONFLICT(id) DO NOTHING RETURNING *`,
    ).bind(
      id, tripId, expense.currency, expense.amount, expense.payerId, expense.splitMethod, JSON.stringify(splits),
      expense.title, expense.date, expense.category, expense.note,
      actor, actor, bot?.name ?? null, bot?.credentialId ?? null, bot?.name ?? null, bot?.credentialId ?? null,
    ),
  ]);
  const row = results[results.length - 1]!.results?.[0] as ExpenseRow | undefined;
  if (!row) return createExpense(db, auth, tripId, id, rawBody);
  return { status: 201, body: presentExpense(row) };
}

export async function patchExpense(db: D1Database, auth: AuthData, tripId: string, id: string, rawBody: unknown): Promise<ExpenseView> {
  assertEntityId(id);
  const body = requireObjectBody(rawBody);
  const expectedVersion = parseExpectedVersion(body.expectedVersion, 1);
  const fields = parseExpenseFields(body);
  if (!EXPENSE_FIELDS.some((f) => f in body)) invalid('沒有可修改的欄位');
  const current = await expenseRecords.loadInTrip(db, tripId, id);
  if (current.version !== expectedVersion) expenseRecords.stale(current);
  const before = presentExpense(current);
  const expense: FullExpense = {
    currency: before.currency, amount: before.amount, payerId: before.payerId, splitMethod: before.splitMethod, splits: before.splits,
    title: before.title, date: before.date, category: before.category, note: before.note, ...fields,
  };
  const state = await loadMemberState(db, tripId);
  const splits = await checkExpenseRules(db, tripId, id, expense, state);

  const actor = auth.userId ?? null;
  const bot = botSourceFromAuth(auth);
  const results = await db.batch([
    ...materializeReferenced(db, tripId, state, expenseMemberIds(expense), auth),
    db.prepare(
      `UPDATE trip_expenses
       SET currency = ?, amount = ?, payer_id = ?, split_method = ?, splits = ?, title = ?, date = ?, category = ?, note = ?,
           updated_by = ?, updated_by_bot_name = ?, updated_by_credential_id = ?, version = version + 1, updated_at = ${NOW}
       WHERE id = ? AND trip_id = ? AND version = ? RETURNING *`,
    ).bind(
      expense.currency, expense.amount, expense.payerId, expense.splitMethod, JSON.stringify(splits),
      expense.title, expense.date, expense.category, expense.note,
      actor, bot?.name ?? null, bot?.credentialId ?? null, id, tripId, expectedVersion,
    ),
  ]);
  const row = results[results.length - 1]!.results?.[0] as ExpenseRow | undefined;
  if (!row) expenseRecords.stale(await expenseRecords.loadInTrip(db, tripId, id));
  return presentExpense(row);
}

export const deleteExpense = expenseRecords.remove;

interface RepaymentFields {
  currency?: string;
  amount?: number;
  fromId?: string;
  toId?: string;
  date?: string;
  note?: string | null;
}

type FullRepayment = Required<RepaymentFields>;

const REPAYMENT_FIELDS = ['currency', 'amount', 'fromId', 'toId', 'date', 'note'] as const;
const REQUIRED_REPAYMENT_FIELDS = ['currency', 'amount', 'fromId', 'toId', 'date'] as const;

function parseRepaymentFields(body: Body): RepaymentFields {
  const out: RepaymentFields = {};
  if ('currency' in body) {
    if (!isSupportedCurrency(body.currency)) invalid('currency 不在幣別清單內');
    out.currency = body.currency;
  }
  if ('amount' in body) {
    if (typeof body.amount !== 'number') invalid('amount 必須是數字（最小單位整數）');
    out.amount = body.amount;
  }
  for (const f of ['fromId', 'toId'] as const) {
    if (f in body) {
      if (typeof body[f] !== 'string') invalid(`${f} 必須是字串`);
      out[f] = body[f] as string;
    }
  }
  if ('date' in body) {
    if (typeof body.date !== 'string' || !isRealDate(body.date)) invalid('date 必須是 YYYY-MM-DD');
    out.date = body.date;
  }
  if ('note' in body) out.note = optionalText(body, 'note', NOTE_MAX);
  return out;
}

async function checkRepaymentRules(db: D1Database, tripId: string, id: string, repayment: FullRepayment, state: MemberState): Promise<void> {
  const settings = presentSettings(tripId, await loadSettingsRow(db, tripId));
  const error = validateRepayment(
    { id, currency: repayment.currency, amount: repayment.amount, fromId: repayment.fromId, toId: repayment.toId },
    { memberIds: state.live.map((m) => m.id), allowedCurrencies: [settings.homeCurrency, ...settings.travelCurrencies] },
  );
  if (error) ruleBroken(error);
}

export type RepaymentView = ReturnType<typeof presentRepayment>;

const repaymentRecords: VersionedRecords<RepaymentRow, RepaymentView> = versionedRecords('trip_expense_repayments', presentRepayment);

export async function createRepayment(db: D1Database, auth: AuthData, tripId: string, id: string, rawBody: unknown): Promise<WriteResult<RepaymentView>> {
  assertEntityId(id);
  const existing = await repaymentRecords.existing(db, tripId, id);
  if (existing) return existing;
  const body = requireObjectBody(rawBody);
  for (const f of REQUIRED_REPAYMENT_FIELDS) if (!(f in body)) invalid(`${f} 必填`);
  const repayment: FullRepayment = { note: null, ...parseRepaymentFields(body) } as FullRepayment;
  const state = await loadMemberState(db, tripId);
  await checkRepaymentRules(db, tripId, id, repayment, state);

  const actor = auth.userId ?? null;
  const bot = botSourceFromAuth(auth);
  const results = await db.batch([
    ...materializeReferenced(db, tripId, state, [repayment.fromId, repayment.toId], auth),
    db.prepare(
      `INSERT INTO trip_expense_repayments
         (id, trip_id, currency, amount, from_id, to_id, date, note,
          created_by, updated_by, created_by_bot_name, created_by_credential_id, updated_by_bot_name, updated_by_credential_id, version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
       ON CONFLICT(id) DO NOTHING RETURNING *`,
    ).bind(
      id, tripId, repayment.currency, repayment.amount, repayment.fromId, repayment.toId, repayment.date, repayment.note,
      actor, actor, bot?.name ?? null, bot?.credentialId ?? null, bot?.name ?? null, bot?.credentialId ?? null,
    ),
  ]);
  const row = results[results.length - 1]!.results?.[0] as RepaymentRow | undefined;
  if (!row) return createRepayment(db, auth, tripId, id, rawBody);
  return { status: 201, body: presentRepayment(row) };
}

export async function patchRepayment(db: D1Database, auth: AuthData, tripId: string, id: string, rawBody: unknown): Promise<RepaymentView> {
  assertEntityId(id);
  const body = requireObjectBody(rawBody);
  const expectedVersion = parseExpectedVersion(body.expectedVersion, 1);
  const fields = parseRepaymentFields(body);
  if (!REPAYMENT_FIELDS.some((f) => f in body)) invalid('沒有可修改的欄位');
  const current = await repaymentRecords.loadInTrip(db, tripId, id);
  if (current.version !== expectedVersion) repaymentRecords.stale(current);
  const before = presentRepayment(current);
  const repayment: FullRepayment = {
    currency: before.currency, amount: before.amount, fromId: before.fromId, toId: before.toId, date: before.date ?? '', note: before.note, ...fields,
  };
  const state = await loadMemberState(db, tripId);
  await checkRepaymentRules(db, tripId, id, repayment, state);

  const actor = auth.userId ?? null;
  const bot = botSourceFromAuth(auth);
  const results = await db.batch([
    ...materializeReferenced(db, tripId, state, [repayment.fromId, repayment.toId], auth),
    db.prepare(
      `UPDATE trip_expense_repayments
       SET currency = ?, amount = ?, from_id = ?, to_id = ?, date = ?, note = ?,
           updated_by = ?, updated_by_bot_name = ?, updated_by_credential_id = ?, version = version + 1, updated_at = ${NOW}
       WHERE id = ? AND trip_id = ? AND version = ? RETURNING *`,
    ).bind(
      repayment.currency, repayment.amount, repayment.fromId, repayment.toId, repayment.date, repayment.note,
      actor, bot?.name ?? null, bot?.credentialId ?? null, id, tripId, expectedVersion,
    ),
  ]);
  const row = results[results.length - 1]!.results?.[0] as RepaymentRow | undefined;
  if (!row) repaymentRecords.stale(await repaymentRecords.loadInTrip(db, tripId, id));
  return presentRepayment(row);
}

export const deleteRepayment = repaymentRecords.remove;
