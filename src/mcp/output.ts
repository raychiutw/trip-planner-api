/**
 * 公開 MCP 工具輸出交給第三方之前的**唯一出口**（#109）。
 *
 * 個資遮罩（#117、ADR-0012 資料最小化）：其他成員只留顯示名稱，email 欄位整個移除（與 omitSubmitterEmail 一致；
 * 公開 MCP 工具不宣告 outputSchema，移除欄位不破壞任何 schema）。使用者本人的 email 照給。
 * 只動這裡；第一方 REST 回應不經過這個函式。
 *
 * 刻意不遮罩：
 * - listInvitations／inviteMember 的受邀 email：擁有者自己輸入、只有 trips:manage 看得到，且 revokeInvitation 要用它當鍵。
 * - listShares 的 createdBy、健檢報告等：存的是 user id，不是 email。
 * - POI、住宿、預約的電話與 email：店家資料，不是成員個資。
 */
import type { McpCallerContext } from './call-handler';

type Row = Record<string, unknown>;
type Masker = (data: unknown, caller: McpCallerContext) => unknown;

const isRow = (v: unknown): v is Row => v !== null && typeof v === 'object' && !Array.isArray(v);

function omit(row: Row, ...keys: string[]): Row {
  const out = { ...row };
  for (const k of keys) delete out[k];
  return out;
}

const mapRows = (data: unknown, fn: (row: Row) => Row): unknown =>
  Array.isArray(data) ? data.map((r) => (isRow(r) ? fn(r) : r)) : data;

const isSelf = (rowUserId: unknown, userId: string | null): boolean => !!userId && rowUserId === userId;

/** listMembers：`[{ email, displayName, userId, ... }]` */
const maskMembers: Masker = (data, { auth }) =>
  mapRows(data, (m) => (isSelf(m.userId, auth.userId) ? m : omit(m, 'email')));

/** listMyTrips：`owner` 是擁有者 email；顯示名稱另有 `ownerDisplayName`。 */
const maskMyTrips: Masker = (data, { auth }) =>
  mapRows(data, (t) => (isSelf(t.ownerUserId, auth.userId) ? t : omit(t, 'owner')));

const sameEmail = (a: unknown, b: string): boolean =>
  typeof a === 'string' && a.trim().toLowerCase() === b.trim().toLowerCase();

/** 旅伴請求列：`submittedBy` 是送出者 email；顯示名稱另有 `submittedByDisplayName`。 */
const maskRequestRow = (row: Row, { auth }: McpCallerContext): Row =>
  sameEmail(row.submittedBy, auth.email) ? row : omit(row, 'submittedBy');

/** listRequests：分頁時 `{ items, hasMore }`，否則陣列；createRequest：單一列。 */
const maskRequests: Masker = (data, caller) => {
  const fn = (r: Row) => maskRequestRow(r, caller);
  if (Array.isArray(data)) return mapRows(data, fn);
  if (isRow(data) && Array.isArray(data.items)) return { ...data, items: mapRows(data.items, fn) };
  return isRow(data) ? fn(data) : data;
};

/** getTripNotes：緊急聯絡人（含家人等私人聯絡人）的電話與 email 一律不給；住宿、預約的店家電話不是成員個資，照給。 */
const maskTripNotes: Masker = (data) =>
  isRow(data) && Array.isArray(data.emergencyContacts)
    ? { ...data, emergencyContacts: mapRows(data.emergencyContacts, (c) => omit(c, 'phone', 'email', 'semanticKey')) }
    : data;

const maskEmergencyContact: Masker = (data) => (isRow(data) ? omit(data, 'phone', 'email', 'semanticKey') : data);

const MASKERS: Record<string, Masker> = {
  listMyTrips: maskMyTrips,
  getTripNotes: maskTripNotes,
  addEmergencyContact: maskEmergencyContact,
  updateEmergencyContact: maskEmergencyContact,
  listMembers: maskMembers,
  listRequests: maskRequests,
  createRequest: maskRequests,
};

export function presentToolOutput(toolName: string, caller: McpCallerContext, data: unknown): unknown {
  const mask = MASKERS[toolName];
  return mask ? mask(data, caller) : data;
}
