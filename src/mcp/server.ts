/**
 * 公開 MCP 的工具定義（ADR-0014）。每個請求由 createMcpHandler 呼叫 factory 建一個新的 McpServer（stateless）。
 *
 * 工具一律以呼叫者的 AuthData（委派憑證）轉呼叫既有 REST handler（見 call-handler.ts），沿用 handler 裡全部的
 * 權限檢查（存取範圍、行程範圍、成員角色）；不直接查表，避免漏掉 handler 內的檢查。
 * 工具入口另外先檢查存取範圍：有些 handler 只要求登入、不檢查存取範圍（例如 poi-search），不會自己檢查。
 *
 * 範圍：讀取（trips:read）、寫入（trips:write）（#109）；刪除（trips:delete）、管理（trips:manage）、收藏（favorites:*）（#110）。
 * 建立行程（新建、匯入、從分享連結複製）與封存行程歸 trips:write（#118）；建立類只接受行程範圍為「全部行程」的憑證（assertCanCreateTrip）。
 * 帳號層級操作（改密碼、刪帳號、管理憑證、個人資料、通知）不提供任何工具。
 * 擁有者層級 handler 以 assertDelegatedScopeAllowed 依存取範圍放行委派憑證，成員角色（僅擁有者等）仍由 handler 判斷。
 */
import { McpServer, type McpRequestContext } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { healthCheckPromptText, healthFindingsSchema } from '../lib/health-report';
import { SHARE_SECTIONS } from '../lib/share';
import { hasTripScope, type AccessScope } from '../lib/permissions';
import { onRequestGet as invitationsGet } from '../routes/handlers/invitations';
import { onRequestPost as invitationsRevokePost } from '../routes/handlers/invitations/revoke';
import { onRequestGet as myTripsGet } from '../routes/handlers/my-trips';
import { onRequestGet as permissionsGet, onRequestPost as permissionsPost } from '../routes/handlers/permissions';
import { onRequestDelete as permissionDelete, onRequestPatch as permissionPatch } from '../routes/handlers/permissions/@id';
import { onRequestGet as favoritesGet, onRequestPost as favoritesPost } from '../routes/handlers/poi-favorites';
import { onRequestDelete as favoriteDelete } from '../routes/handlers/poi-favorites/@id';
import { onRequestPost as favoriteAddToTripPost } from '../routes/handlers/poi-favorites/@id/add-to-trip';
import { onRequestGet as poiSearchGet } from '../routes/handlers/poi-search';
import { onRequestPatch as poisPatch } from '../routes/handlers/pois/@id';
import { onRequestPost as poisEnrichPost } from '../routes/handlers/pois/@id/enrich';
import { onRequestPost as shareClonePost } from '../routes/handlers/share/@token/clone';
import { onRequestPost as tripsPost } from '../routes/handlers/trips';
import { onRequestPost as tripsImportPost } from '../routes/handlers/trips/import';
import { onRequestDelete as tripDelete, onRequestGet as tripGet, onRequestPut as tripPut } from '../routes/handlers/trips/@id';
import { onRequestDelete as archiveDelete, onRequestPut as archivePut } from '../routes/handlers/trips/@id/archive';
import { onRequestGet as daysGet, onRequestPost as daysPost } from '../routes/handlers/trips/@id/days';
import { onRequestPost as daysShiftPost } from '../routes/handlers/trips/@id/days/shift';
import { onRequestDelete as daysNumDelete, onRequestGet as daysNumGet, onRequestPatch as daysNumPatch } from '../routes/handlers/trips/@id/days/@num';
import { onRequestPost as daysNumEntriesPost } from '../routes/handlers/trips/@id/days/@num/entries';
import { onRequestDelete as entryDelete, onRequestGet as entryGet, onRequestPatch as entryPatch } from '../routes/handlers/trips/@id/entries/@eid';
import { onRequestPost as alternatesPost } from '../routes/handlers/trips/@id/entries/@eid/alternates';
import { onRequestDelete as alternateDelete } from '../routes/handlers/trips/@id/entries/@eid/alternates/@poiId';
import { onRequestPatch as alternatesReorderPatch } from '../routes/handlers/trips/@id/entries/@eid/alternates/reorder';
import { onRequestPatch as entryMasterPatch } from '../routes/handlers/trips/@id/entries/@eid/master';
import { onRequestPut as entryPoiIdPut } from '../routes/handlers/trips/@id/entries/@eid/poi-id';
import { onRequestPatch as entryPoiPatch } from '../routes/handlers/trips/@id/entries/@eid/pois/@poiId';
import { onRequestDelete as expenseMemberDelete, onRequestPatch as expenseMemberPatch, onRequestPut as expenseMemberPut } from '../routes/handlers/trips/@id/expense-members/@memberId';
import { onRequestPatch as expenseSettingsPatch } from '../routes/handlers/trips/@id/expense-settings';
import { onRequestDelete as expenseDelete, onRequestPatch as expensePatch, onRequestPut as expensePut } from '../routes/handlers/trips/@id/expenses/@expenseId';
import { onRequestGet as ledgerGet } from '../routes/handlers/trips/@id/ledger';
import { onRequestDelete as repaymentDelete, onRequestPatch as repaymentPatch, onRequestPut as repaymentPut } from '../routes/handlers/trips/@id/repayments/@repaymentId';
import { onRequestGet as healthCheckGet, onRequestPut as healthCheckPut } from '../routes/handlers/trips/@id/health-check';
import { onRequestGet as notesAggregateGet } from '../routes/handlers/trips/@id/notes';
import { onRequestPost as emergencyPost } from '../routes/handlers/trips/@id/notes/emergency';
import { onRequestDelete as emergencyDelete, onRequestPatch as emergencyPatch } from '../routes/handlers/trips/@id/notes/emergency/@rowId';
import { onRequestPost as flightsPost } from '../routes/handlers/trips/@id/notes/flights';
import { onRequestDelete as flightDelete, onRequestPatch as flightPatch } from '../routes/handlers/trips/@id/notes/flights/@rowId';
import { onRequestPost as lodgingsPost } from '../routes/handlers/trips/@id/notes/lodgings';
import { onRequestDelete as lodgingDelete, onRequestPatch as lodgingPatch } from '../routes/handlers/trips/@id/notes/lodgings/@rowId';
import { onRequestPost as pretripPost } from '../routes/handlers/trips/@id/notes/pretrip';
import { onRequestDelete as pretripDelete, onRequestPatch as pretripPatch } from '../routes/handlers/trips/@id/notes/pretrip/@rowId';
import { onRequestPost as reservationsPost } from '../routes/handlers/trips/@id/notes/reservations';
import { onRequestDelete as reservationDelete, onRequestPatch as reservationPatch } from '../routes/handlers/trips/@id/notes/reservations/@rowId';
import { onRequestPost as recomputePost } from '../routes/handlers/trips/@id/recompute-travel';
import { onRequestPatch as segmentPatch } from '../routes/handlers/trips/@id/segments/@sid';
import { onRequestPost as segmentsPost } from '../routes/handlers/trips/@id/segments/index';
import { onRequestGet as sharesGet, onRequestPost as sharesPost } from '../routes/handlers/trips/@id/shares';
import { onRequestDelete as shareDelete, onRequestPatch as sharePatch } from '../routes/handlers/trips/@id/shares/@shareId';
import { callHandler, type HandlerCall, type LegacyHandlerFn, type McpCallerContext } from './call-handler';
import { NOTES_PROMPT } from './notes-prompt';
import { AppError, errorResponse } from '../errors';
import { parseMoney, parseSplits, type SplitInput } from './expense-input';
import { POI_TYPE_WHITELIST } from '../lib/poi';
import { MAX_DAY_LABEL_LEN } from '../lib/validate';
import { MAX_SEGMENT_DESCRIPTION_LEN } from '../lib/travelMode';
import { EXPENSE_CATEGORIES } from '../lib/expense-ledger-rules';
import type { SplitMethod } from '../lib/split-core';
import { presentExpense, presentLedger, presentRepayment, presentSettlement } from './expense-output';
import { presentToolOutput } from './output';

export type { McpCallerContext } from './call-handler';

export const MCP_SERVER_INFO = { name: 'tripline', version: '0.3.0' } as const;

// ── 共用的輸入欄位 ────────────────────────────────────────────────────────────
const tripId = z.string().min(1).max(100).describe('行程 id（listMyTrips 的 tripId）');
const dayNum = z.number().int().min(1).max(365).describe('第幾天（從 1 開始）');
const entryId = z.number().int().positive().describe('行程項目 id（getDay 的 timeline[].id）');
const poiId = z.number().int().positive().describe('POI id');
const entryPoisVersion = z.string().max(100).optional().describe('樂觀鎖版本（getEntry／getDay 回傳的 entryPoisVersion）；不符回 STALE_ENTRY');
const shareId = z.number().int().positive().describe('分享連結 id（listShares 的 id）');
const shareFields = {
  label: z.string().max(80).optional(),
  visibleSections: z.array(z.enum(SHARE_SECTIONS)).max(SHARE_SECTIONS.length).optional()
    .describe('除了行程本身之外，公開哪些筆記區塊；建立時預設 flights、lodgings、pretrip'),
  expiresAt: z.number().int().positive().nullable().optional().describe('到期時間（epoch 毫秒，必須在現在之後、一年內，否則會被拒絕）；null＝不過期'),
  anonymous: z.boolean().optional().describe('true＝分享頁不顯示建立者'),
};
const hhmm = z.string().regex(/^\d{2}:\d{2}$/).describe('HH:MM');
const poiPayload = z.object({
  name: z.string().min(1).max(200),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  type: z.string().max(30).optional(),
  category: z.string().max(100).optional(),
  address: z.string().max(500).optional(),
  rating: z.number().min(0).max(5).nullable().optional(),
  country: z.string().max(10).optional(),
  place_id: z.string().max(300).optional(),
  source: z.string().max(30).optional(),
}).describe('新 POI（通常來自 poiSearch 的結果）；以座標 find-or-create');

/** 路徑片段一律編碼（tripId 等字串不能改變路徑結構）。 */
const seg = (v: string | number) => encodeURIComponent(String(v));

const destinationInput = z.object({
  name: z.string().min(1).max(200),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  day_quota: z.number().int().min(0).max(30).optional(),
  sub_areas: z.array(z.string().max(100)).max(30).optional(),
  country: z.string().length(2).optional().describe('ISO 3166-1 alpha-2'),
});
const tripVersion = z.number().int().min(0).optional().describe('樂觀鎖版本（getTrip 的 version）；不符回 STALE_ENTRY');
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

interface TravelRow {
  type: string | null; submode: string | null; sameplace: boolean; min: number | null;
  source: string | null; segmentId: number; toEntryId: number;
}
const TRAVEL_MODES = { car: 'driving', walk: 'walking', transit: 'transit' } as const;

/** 找出這個行程項目到同一天下一個項目的交通段；重排後殘留、不再相鄰的段視為沒有。 */
async function currentTravel(caller: McpCallerContext, id: string, eid: number): Promise<{ nextId: number; travel: TravelRow | null }> {
  const res = await callHandler(h(daysGet), caller, { method: 'GET', path: `/api/trips/${seg(id)}/days`, params: { id }, query: { all: '1' } });
  if (!res.ok) throw new HandlerFailure(res);
  const days = (await res.json()) as Array<{ timeline: Array<{ id: number; travel: TravelRow | null }> }>;
  for (const { timeline } of days) {
    const i = timeline.findIndex((e) => e.id === eid);
    if (i < 0) continue;
    const next = timeline[i + 1];
    if (!next) throw new AppError('DATA_VALIDATION', '這是當天最後一個行程項目，沒有下一段交通');
    const travel = timeline[i]!.travel;
    return { nextId: next.id, travel: travel?.toEntryId === next.id ? travel : null };
  }
  throw new AppError('DATA_NOT_FOUND', '找不到此行程項目');
}

// ── 工具定義 ─────────────────────────────────────────────────────────────────
interface RestTool<S extends z.ZodObject<z.ZodRawShape>> {
  name: string;
  title: string;
  description: string;
  scope: AccessScope;
  input: S;
  handler: LegacyHandlerFn;
  call: (args: z.infer<S>, caller: McpCallerContext) => HandlerCall | Promise<HandlerCall>;
  derive?: (data: unknown, args: z.infer<S>) => unknown;
  /** handler 回陣列時包成物件（structuredContent 必須是物件）；預設包成 `{ items }`。 */
  wrapKey?: string;
  /** 會刪除資料或撤銷存取（MCP destructiveHint）。 */
  destructive?: boolean;
  /** 只讀不寫；預設依 scope（`*:read` 為唯讀）。trips:manage 底下的列表工具要明確標 true。 */
  readOnly?: boolean;
}

const defineTool = <S extends z.ZodObject<z.ZodRawShape>>(t: RestTool<S>) => t as unknown as RestTool<z.ZodObject<z.ZodRawShape>>;
const h = (fn: unknown) => fn as LegacyHandlerFn;
const segmentWrite: LegacyHandlerFn = (c) => (c.request.method === 'POST' ? h(segmentsPost) : h(segmentPatch))(c);

const noteRowId = z.number().int().positive().describe('筆記項目 id（getTripNotes 回傳的 id）');
const noteVersion = z.number().int().min(0).optional().describe('樂觀鎖版本（getTripNotes 回傳的 version）；不符回 STALE_ENTRY');
const text = (max: number) => z.string().max(max);

interface NoteSection {
  name: string;
  label: string;
  path: string;
  required: z.ZodRawShape;
  optional: z.ZodRawShape;
  addOnly?: z.ZodRawShape;
  post: unknown;
  patch: unknown;
  remove: unknown;
}

const NOTE_RULES = '人工維護的項目（managedBy=human）不能修改或刪除（回 NOTES_HUMAN_MANAGED）；寫入會標示來源 Bot 與時間。規則見 prompt trip-notes。';

function noteTools(s: NoteSection) {
  const base = (a: { tripId: string }) => `/api/trips/${seg(a.tripId)}/notes/${s.path}`;
  return [
    defineTool({
      name: `add${s.name}`, title: `新增${s.label}`, scope: 'trips:write',
      description: `新增一筆${s.label}筆記，立即生效；同一筆已存在時不重複新增，回傳既有的那筆並帶 duplicate=true。需要 trips:write，且你在該行程是擁有者或成員。${NOTE_RULES}`,
      input: z.object({ tripId, ...s.required, ...z.object({ ...s.optional, ...s.addOnly }).partial().shape }),
      handler: h(s.post),
      call: ({ tripId: id, ...body }) => ({ method: 'POST', path: base({ tripId: id }), params: { id }, body }),
    }),
    defineTool({
      name: `update${s.name}`, title: `修改${s.label}`, scope: 'trips:write',
      description: `修改一筆由 Bot 維護的${s.label}筆記（只帶要改的欄位）；改完會與另一筆重複時回 DATA_CONFLICT，不寫入。需要 trips:write，且你在該行程是擁有者或成員。${NOTE_RULES}`,
      input: z.object({ tripId, rowId: noteRowId, expectedVersion: noteVersion, ...z.object({ ...s.required, ...s.optional }).partial().shape }),
      handler: h(s.patch),
      call: ({ tripId: id, rowId, ...body }) => ({
        method: 'PATCH', path: `${base({ tripId: id })}/${rowId}`, params: { id, rowId: String(rowId) }, body,
      }),
    }),
    defineTool({
      name: `delete${s.name}`, title: `刪除${s.label}`, scope: 'trips:delete', destructive: true,
      description: `刪除一筆由 Bot 維護的${s.label}筆記。需要 trips:delete，且你在該行程是擁有者或成員。${NOTE_RULES}`,
      input: z.object({ tripId, rowId: noteRowId, expectedVersion: noteVersion }),
      handler: h(s.remove),
      call: (a) => ({ method: 'DELETE', path: `${base(a)}/${a.rowId}`, params: { id: a.tripId, rowId: String(a.rowId) }, query: { expectedVersion: a.expectedVersion } }),
    }),
  ];
}

const NOTE_SECTIONS: NoteSection[] = [
  {
    name: 'Flight', label: '航班', path: 'flights',
    required: { flight_no: text(20).min(1).describe('航班編號，例如 JX800') },
    optional: {
      airline: text(100), cabin_class: text(50), depart_airport: text(100), arrive_airport: text(100),
      depart_at: text(30).describe('當地時間 YYYY-MM-DDTHH:MM'), arrive_at: text(30).describe('當地時間 YYYY-MM-DDTHH:MM'), note: text(2000),
    },
    post: flightsPost, patch: flightPatch, remove: flightDelete,
  },
  {
    name: 'Lodging', label: '住宿', path: 'lodgings',
    required: { name: text(200).min(1) },
    optional: {
      address: text(500), check_in_at: text(30).describe('YYYY-MM-DDTHH:MM'), check_out_at: text(30).describe('YYYY-MM-DDTHH:MM'),
      booking_no: text(100), phone: text(50), note: text(2000),
    },
    post: lodgingsPost, patch: lodgingPatch, remove: lodgingDelete,
  },
  {
    name: 'Reservation', label: '預訂', path: 'reservations',
    required: { title: text(200).min(1) },
    optional: {
      kind: z.enum(['restaurant', 'experience', 'ticket', 'transport', 'other']), reserved_at: text(30).describe('YYYY-MM-DDTHH:MM'),
      party_size: z.number().int().min(0).max(999), reservation_no: text(100), phone: text(50), note: text(2000),
    },
    post: reservationsPost, patch: reservationPatch, remove: reservationDelete,
  },
  {
    name: 'PretripNote', label: '行前須知', path: 'pretrip',
    required: { section: text(50).min(1).describe('分類，例如 貨幣、插座、簽證、通訊'), title: text(100).min(1), content: text(1000).min(1).describe('markdown 文字') },
    optional: {},
    addOnly: { ai_source: z.enum(['general-tips', 'lodging-tips']).describe('general-tips＝旅遊須知（預設）；lodging-tips＝住宿提醒') },
    post: pretripPost, patch: pretripPatch, remove: pretripDelete,
  },
  {
    name: 'EmergencyContact', label: '緊急聯絡', path: 'emergency',
    required: { name: text(100).min(1), kind: z.enum(['personal', 'embassy', 'police', 'medical', 'insurance', 'hotel', 'other']) },
    optional: { relationship: text(100), phone: text(50), email: text(254) },
    post: emergencyPost, patch: emergencyPatch, remove: emergencyDelete,
  },
];

class HandlerFailure extends Error {
  constructor(readonly res: Response) {
    super('handler failure');
  }
}

const invalidInput = (message: string): never => {
  throw new AppError('DATA_VALIDATION', message);
};

const newId = () => crypto.randomUUID();
const ledgerPath = (id: string) => `/api/trips/${seg(id)}`;

async function currentLedgerItem(caller: McpCallerContext, tripId: string, kind: 'expenses' | 'repayments', id: string) {
  const res = await callHandler(h(ledgerGet), caller, { method: 'GET', path: `${ledgerPath(tripId)}/ledger`, params: { id: tripId } });
  if (!res.ok) throw new HandlerFailure(res);
  const ledger = (await res.json()) as Record<string, Array<{ id: string; currency: string; splitMethod?: SplitMethod }> | undefined>;
  const item = ledger[kind]?.find((x) => x.id === id);
  if (!item) throw new AppError('DATA_NOT_FOUND');
  return item;
}

const EXPENSE_RULES = '金額一律是十進位字串（例如 "100.50"，小數位數不超過該幣別的最小單位）。寫入會標示來源 Bot。';
const SPLIT_RULES = '分攤值 value 一律是字串：equal 不帶 value；exact＝十進位金額字串，加總等於 amount；percent＝百分比字串（例如 "33.33"，最多 2 位小數），加總 100；shares＝正整數字串（例如 "2"）。';
const entityId = z.string().max(100);
const clientId = (label: string) => entityId.optional().describe(`${label} id（小寫 UUID）；不給就由伺服器產生。重送同一個 id 不會重複新增，回傳既有的那筆`);
const expectedVersion = (min: number) => z.number().int().min(min).describe('樂觀鎖版本（getExpenseLedger 回傳的 version）；不符回 STALE_ENTRY');
const moneyInput = z.string().max(30).describe('十進位字串，例如 "100.50"');
const currencyCode = z.string().max(10).describe('幣別代碼（必須是分帳設定的本國或旅行幣別）');
const splitMethodInput = z.enum(['equal', 'exact', 'percent', 'shares']);
const splitsInput = z.array(z.object({ memberId: entityId, value: z.string().max(30).optional() })).min(1).max(100).describe(SPLIT_RULES);
const expenseDate = z.string().max(10).describe('YYYY-MM-DD；支出日期必填，修改時不能清掉');
const expenseExtras = {
  title: z.string().max(100).nullable(),
  category: z.enum(EXPENSE_CATEGORIES).nullable(),
  note: z.string().max(2000).nullable(),
};
const memberFields = {
  name: z.string().min(1).max(50),
  defaultIncluded: z.boolean().describe('新支出是否預設包含這位成員'),
  defaultShares: z.number().int().min(1).describe('預設份數'),
  sortOrder: z.number().int(),
};
const MEMBER_RULES = 'Bot 不能幫分帳成員對應帳號（不接受 userId）。';

const EXPENSE_WRITE_TOOLS = [
  defineTool({
    name: 'updateExpenseSettings', title: '修改分帳設定', scope: 'trips:write',
    description: '修改行程的分帳設定（只帶要改的欄位）：本國幣別、旅行幣別（第一個是預設幣別）、結算幣別，以及「其他幣別 → 結算幣別」的匯率（十進位字串）。被支出或還款用到的幣別不能移除（回 EXPENSE_CURRENCY_IN_USE）。需要 trips:write，且你在該行程是擁有者或成員。',
    input: z.object({
      tripId, expectedVersion: expectedVersion(0).describe('getExpenseLedger 的 settings.version；還沒設定過是 0'),
      homeCurrency: currencyCode.optional(),
      travelCurrencies: z.array(z.string().max(10)).max(30).optional(),
      settlementCurrency: z.string().max(10).nullable().optional(),
      rates: z.record(z.string().max(10), z.string().max(30)).optional().describe('例如 { "JPY": "0.21" }：1 單位該幣別換多少結算幣別'),
    }),
    handler: h(expenseSettingsPatch),
    call: ({ tripId: id, ...body }) => ({ method: 'PATCH', path: `${ledgerPath(id)}/expense-settings`, params: { id }, body }),
  }),
  defineTool({
    name: 'addExpenseMember', title: '新增分帳成員', scope: 'trips:write',
    description: `新增一位分帳成員（例如沒有帳號的旅伴）。${MEMBER_RULES}需要 trips:write，且你在該行程是擁有者或成員。`,
    input: z.strictObject({ tripId, memberId: clientId('分帳成員'), name: memberFields.name, ...z.object(memberFields).omit({ name: true }).partial().shape }),
    handler: h(expenseMemberPut),
    call: ({ tripId: id, memberId, name, defaultIncluded, defaultShares, sortOrder }) => {
      const mid = memberId ?? newId();
      return { method: 'PUT', path: `${ledgerPath(id)}/expense-members/${seg(mid)}`, params: { id, memberId: mid }, body: { name, defaultIncluded, defaultShares, sortOrder } };
    },
  }),
  defineTool({
    name: 'updateExpenseMember', title: '修改分帳成員', scope: 'trips:write',
    description: `修改分帳成員（只帶要改的欄位）；自動帶入、還沒修改過的成員 version 是 0。${MEMBER_RULES}需要 trips:write，且你在該行程是擁有者或成員。`,
    input: z.strictObject({ tripId, memberId: entityId, expectedVersion: expectedVersion(0), ...z.object(memberFields).partial().shape }),
    handler: h(expenseMemberPatch),
    call: ({ tripId: id, memberId, expectedVersion: v, name, defaultIncluded, defaultShares, sortOrder }) => ({
      method: 'PATCH', path: `${ledgerPath(id)}/expense-members/${seg(memberId)}`, params: { id, memberId },
      body: { expectedVersion: v, name, defaultIncluded, defaultShares, sortOrder },
    }),
  }),
  defineTool({
    name: 'deleteExpenseMember', title: '刪除分帳成員', scope: 'trips:delete', destructive: true,
    description: '刪除分帳成員；被支出或還款引用時不能刪（回 EXPENSE_MEMBER_IN_USE）。需要 trips:delete，且你在該行程是擁有者或成員。',
    input: z.object({ tripId, memberId: entityId, expectedVersion: expectedVersion(0) }),
    handler: h(expenseMemberDelete),
    call: (a) => ({
      method: 'DELETE', path: `${ledgerPath(a.tripId)}/expense-members/${seg(a.memberId)}`, params: { id: a.tripId, memberId: a.memberId },
      query: { expectedVersion: a.expectedVersion },
    }),
  }),
  defineTool({
    name: 'addExpense', title: '新增支出', scope: 'trips:write',
    description: `新增一筆支出（一次一筆）。${EXPENSE_RULES}${SPLIT_RULES}需要 trips:write，且你在該行程是擁有者或成員。`,
    input: z.object({
      tripId, expenseId: clientId('支出'), currency: currencyCode, amount: moneyInput, payerId: entityId.describe('付款的分帳成員 id'),
      splitMethod: splitMethodInput, splits: splitsInput, date: expenseDate, ...z.object(expenseExtras).partial().shape,
    }),
    handler: h(expensePut),
    derive: (data) => presentExpense(data),
    call: ({ tripId: id, expenseId, amount, splits, ...rest }) => {
      const eid = expenseId ?? newId();
      return {
        method: 'PUT', path: `${ledgerPath(id)}/expenses/${seg(eid)}`, params: { id, expenseId: eid },
        body: { ...rest, amount: parseMoney(amount, rest.currency, 'amount'), splits: parseSplits(rest.splitMethod, splits as SplitInput[], rest.currency) },
      };
    },
  }),
  defineTool({
    name: 'updateExpense', title: '修改支出', scope: 'trips:write',
    description: `修改一筆支出（只帶要改的欄位；改幣別時要一起給 amount）。${EXPENSE_RULES}${SPLIT_RULES}需要 trips:write，且你在該行程是擁有者或成員。`,
    input: z.object({
      tripId, expenseId: entityId, expectedVersion: expectedVersion(1),
      currency: currencyCode.optional(), amount: moneyInput.optional(), payerId: entityId.optional(),
      splitMethod: splitMethodInput.optional(), splits: splitsInput.optional(), date: expenseDate.optional(), ...z.object(expenseExtras).partial().shape,
    }),
    handler: h(expensePatch),
    derive: (data) => presentExpense(data),
    call: async ({ tripId: id, expenseId, amount, splits, ...rest }, caller) => {
      if (rest.currency !== undefined && amount === undefined) invalidInput('改幣別時要一起給 amount');
      let currency = rest.currency;
      let method = rest.splitMethod;
      if ((amount !== undefined && currency === undefined) || (splits !== undefined && (method === undefined || (method === 'exact' && currency === undefined)))) {
        const current = await currentLedgerItem(caller, id, 'expenses', expenseId);
        currency ??= current.currency;
        method ??= current.splitMethod;
      }
      return {
        method: 'PATCH', path: `${ledgerPath(id)}/expenses/${seg(expenseId)}`, params: { id, expenseId },
        body: {
          ...rest,
          ...(amount !== undefined ? { amount: parseMoney(amount, currency!, 'amount') } : {}),
          ...(splits !== undefined ? { splits: parseSplits(method!, splits as SplitInput[], currency) } : {}),
        },
      };
    },
  }),
  defineTool({
    name: 'deleteExpense', title: '刪除支出', scope: 'trips:delete', destructive: true,
    description: '刪除一筆支出。需要 trips:delete，且你在該行程是擁有者或成員。',
    input: z.object({ tripId, expenseId: entityId, expectedVersion: expectedVersion(1) }),
    handler: h(expenseDelete),
    call: (a) => ({
      method: 'DELETE', path: `${ledgerPath(a.tripId)}/expenses/${seg(a.expenseId)}`, params: { id: a.tripId, expenseId: a.expenseId },
      query: { expectedVersion: a.expectedVersion },
    }),
  }),
  defineTool({
    name: 'addRepayment', title: '新增還款', scope: 'trips:write',
    description: `記一筆還款（fromId 付給 toId，不能是同一人）。${EXPENSE_RULES}需要 trips:write，且你在該行程是擁有者或成員。`,
    input: z.object({
      tripId, repaymentId: clientId('還款'), currency: currencyCode, amount: moneyInput,
      fromId: entityId.describe('付款的分帳成員 id'), toId: entityId.describe('收款的分帳成員 id'),
      date: z.string().max(10).describe('YYYY-MM-DD'), note: z.string().max(2000).nullable().optional(),
    }),
    handler: h(repaymentPut),
    derive: (data) => presentRepayment(data),
    call: ({ tripId: id, repaymentId, amount, ...rest }) => {
      const rid = repaymentId ?? newId();
      return {
        method: 'PUT', path: `${ledgerPath(id)}/repayments/${seg(rid)}`, params: { id, repaymentId: rid },
        body: { ...rest, amount: parseMoney(amount, rest.currency, 'amount') },
      };
    },
  }),
  defineTool({
    name: 'updateRepayment', title: '修改還款', scope: 'trips:write',
    description: `修改一筆還款（只帶要改的欄位；改幣別時要一起給 amount）。${EXPENSE_RULES}需要 trips:write，且你在該行程是擁有者或成員。`,
    input: z.object({
      tripId, repaymentId: entityId, expectedVersion: expectedVersion(1),
      currency: currencyCode.optional(), amount: moneyInput.optional(), fromId: entityId.optional(), toId: entityId.optional(),
      date: z.string().max(10).optional(), note: z.string().max(2000).nullable().optional(),
    }),
    handler: h(repaymentPatch),
    derive: (data) => presentRepayment(data),
    call: async ({ tripId: id, repaymentId, amount, ...rest }, caller) => {
      if (rest.currency !== undefined && amount === undefined) invalidInput('改幣別時要一起給 amount');
      const currency = amount !== undefined && rest.currency === undefined
        ? (await currentLedgerItem(caller, id, 'repayments', repaymentId)).currency
        : rest.currency;
      return {
        method: 'PATCH', path: `${ledgerPath(id)}/repayments/${seg(repaymentId)}`, params: { id, repaymentId },
        body: { ...rest, ...(amount !== undefined ? { amount: parseMoney(amount, currency!, 'amount') } : {}) },
      };
    },
  }),
  defineTool({
    name: 'deleteRepayment', title: '刪除還款', scope: 'trips:delete', destructive: true,
    description: '刪除一筆還款。需要 trips:delete，且你在該行程是擁有者或成員。',
    input: z.object({ tripId, repaymentId: entityId, expectedVersion: expectedVersion(1) }),
    handler: h(repaymentDelete),
    call: (a) => ({
      method: 'DELETE', path: `${ledgerPath(a.tripId)}/repayments/${seg(a.repaymentId)}`, params: { id: a.tripId, repaymentId: a.repaymentId },
      query: { expectedVersion: a.expectedVersion },
    }),
  }),
];

export const TOOLS = [
  // ── 讀取（trips:read）──
  defineTool({
    name: 'listMyTrips', title: '我的行程列表', scope: 'trips:read', wrapKey: 'trips',
    description: '列出目前使用者能存取的行程（自己擁有或受邀加入的），只含存取權杖行程範圍內的行程。需要 trips:read。',
    input: z.object({}),
    handler: h(myTripsGet),
    call: () => ({ method: 'GET', path: '/api/my-trips' }),
  }),
  defineTool({
    name: 'getTrip', title: '讀取行程', scope: 'trips:read',
    description: '讀取行程的基本資料（名稱、天數、目的地等）。需要 trips:read。',
    input: z.object({ tripId }),
    handler: h(tripGet),
    call: (a) => ({ method: 'GET', path: `/api/trips/${seg(a.tripId)}`, params: { id: a.tripId } }),
  }),
  defineTool({
    name: 'listDays', title: '行程的天', scope: 'trips:read',
    description: '列出行程的每一天（摘要）；full=true 回每天的完整內容。需要 trips:read。',
    input: z.object({ tripId, full: z.boolean().optional() }),
    handler: h(daysGet),
    call: (a) => ({ method: 'GET', path: `/api/trips/${seg(a.tripId)}/days`, params: { id: a.tripId }, query: { all: a.full ? '1' : undefined } }),
  }),
  defineTool({
    name: 'getDay', title: '讀取某一天', scope: 'trips:read',
    description: '讀取行程某一天的完整內容（timeline，含每個行程項目的 POI）。需要 trips:read。',
    input: z.object({ tripId, dayNum }),
    handler: h(daysNumGet),
    call: (a) => ({ method: 'GET', path: `/api/trips/${seg(a.tripId)}/days/${a.dayNum}`, params: { id: a.tripId, num: String(a.dayNum) } }),
  }),
  defineTool({
    name: 'getEntry', title: '讀取行程項目', scope: 'trips:read',
    description: '讀取單一行程項目（含正選與備選 POI、entryPoisVersion）。需要 trips:read。',
    input: z.object({ tripId, entryId }),
    handler: h(entryGet),
    call: (a) => ({ method: 'GET', path: `/api/trips/${seg(a.tripId)}/entries/${a.entryId}`, params: { id: a.tripId, eid: String(a.entryId) } }),
  }),
  defineTool({
    name: 'poiSearch', title: '搜尋 POI', scope: 'trips:read',
    description: '以文字搜尋地點（Google Maps），取得 place_id 與座標，可再交給 addEntry／addAlternate／setEntryPoi。需要 trips:read。',
    input: z.object({
      q: z.string().min(2).max(200).describe('地點名稱＋地區，例如「美麗海水族館 沖繩」'),
      region: z.string().max(20).optional().describe('國家代碼（JP、TW、KR）或城市名稱'),
      limit: z.number().int().min(1).max(20).optional(),
    }),
    handler: h(poiSearchGet),
    call: (a) => ({ method: 'GET', path: '/api/poi-search', query: { q: a.q, region: a.region, limit: a.limit } }),
  }),
  defineTool({
    name: 'getHealthCheck', title: '行程健檢結果', scope: 'trips:read',
    description: '讀取行程最近一次的健檢報告。需要 trips:read。',
    input: z.object({ tripId }),
    handler: h(healthCheckGet),
    call: (a) => ({ method: 'GET', path: `/api/trips/${seg(a.tripId)}/health-check`, params: { id: a.tripId } }),
  }),
  defineTool({
    name: 'getTripNotes', title: '行程筆記', scope: 'trips:read',
    description: '讀取行程筆記（航班、住宿、預約、行前準備、緊急聯絡）。需要 trips:read。',
    input: z.object({ tripId }),
    handler: h(notesAggregateGet),
    call: (a) => ({ method: 'GET', path: `/api/trips/${seg(a.tripId)}/notes`, params: { id: a.tripId } }),
  }),
  defineTool({
    name: 'getExpenseLedger', title: '讀取整本帳', scope: 'trips:read',
    description: '讀取行程的分帳：分帳設定（本國、旅行、結算幣別與匯率）、分帳成員、支出，以及你對應的成員（myMemberId）。金額是十進位字串（例如 "100.50"），currencies 列出用到的幣別與小數位數；分攤值 value 一律是字串：指定金額（exact）是十進位金額字串，百分比（percent）是百分比字串（例如 "33.33"），份數（shares）是整數字串（例如 "2"），均分（equal）不帶 value。需要 trips:read，且你是該行程的成員（已發布行程的非成員也讀不到）。',
    input: z.object({ tripId }),
    handler: h(ledgerGet),
    call: (a) => ({ method: 'GET', path: `/api/trips/${seg(a.tripId)}/ledger`, params: { id: a.tripId } }),
    derive: (data) => presentLedger(data),
  }),
  defineTool({
    name: 'getExpenseSettlement', title: '分帳結算', scope: 'trips:read',
    description: '依整本帳算出結算：每個幣別各自的成員餘額（付出 paid、應付 owed、還出 sent、收到 received、淨額 net，正數代表別人欠他）與最少筆數的轉帳建議；設了結算幣別且匯率齊全時，combined 是換算成結算幣別後的合併結算，缺匯率時 missingRates 列出缺的幣別。金額是十進位字串。需要 trips:read，且你是該行程的成員（已發布行程的非成員也讀不到）。',
    input: z.object({ tripId }),
    handler: h(ledgerGet),
    call: (a) => ({ method: 'GET', path: `/api/trips/${seg(a.tripId)}/ledger`, params: { id: a.tripId } }),
    derive: (data) => presentSettlement(data),
  }),

  // ── 寫入（trips:write）──
  defineTool({
    name: 'addEntry', title: '新增行程項目', scope: 'trips:write',
    description: '在指定的那一天新增行程項目（name 必填，會自動建立或沿用 POI）。需要 trips:write，且你在該行程是擁有者或成員。',
    input: z.object({
      tripId, dayNum,
      name: z.string().min(1).max(200),
      poi_type: z.enum(['hotel', 'restaurant', 'shopping', 'parking', 'attraction', 'transport', 'activity', 'other']).optional(),
      description: z.string().max(2000).optional(),
      note: z.string().max(2000).optional(),
      lat: z.number().min(-90).max(90).optional(),
      lng: z.number().min(-180).max(180).optional(),
      rating: z.number().min(0).max(5).nullable().optional(),
      place_id: z.string().max(300).optional(),
      start_time: hhmm.optional(),
      end_time: hhmm.optional(),
      sort_order: z.number().int().min(0).optional(),
      source: z.string().max(30).optional(),
    }),
    handler: h(daysNumEntriesPost),
    call: ({ tripId: id, dayNum: n, ...body }) => ({ method: 'POST', path: `/api/trips/${seg(id)}/days/${n}/entries`, params: { id, num: String(n) }, body }),
  }),
  defineTool({
    name: 'patchEntry', title: '修改行程項目', scope: 'trips:write',
    description: '修改行程項目的時間、排序、說明，或移到同行程的另一天（day_id）。需要 trips:write。',
    input: z.object({
      tripId, entryId,
      day_id: z.number().int().positive().optional().describe('移到同行程的另一天（trip_days.id）'),
      sort_order: z.number().int().min(0).optional(),
      start_time: hhmm.nullable().optional(),
      end_time: hhmm.nullable().optional(),
      description: z.string().max(2000).nullable().optional(),
      expectedVersion: z.number().int().optional().describe('樂觀鎖版本（getEntry 的 version）'),
    }),
    handler: h(entryPatch),
    call: ({ tripId: id, entryId: eid, ...body }) => ({ method: 'PATCH', path: `/api/trips/${seg(id)}/entries/${eid}`, params: { id, eid: String(eid) }, body }),
  }),
  defineTool({
    name: 'addAlternate', title: '新增備選 POI', scope: 'trips:write',
    description: '在行程項目下新增備選 POI：給既有的 poiId，或給 poi（通常來自 poiSearch）。需要 trips:write。',
    input: z.object({ tripId, entryId, poiId: poiId.optional(), poi: poiPayload.optional(), entryPoisVersion }),
    handler: h(alternatesPost),
    call: (a) => ({
      method: 'POST', path: `/api/trips/${seg(a.tripId)}/entries/${a.entryId}/alternates`, params: { id: a.tripId, eid: String(a.entryId) },
      body: { ...(a.poiId !== undefined ? { poiId: a.poiId } : a.poi), entryPoisVersion: a.entryPoisVersion },
    }),
  }),
  defineTool({
    name: 'swapMaster', title: '更換正選 POI', scope: 'trips:write',
    description: '把行程項目的正選 POI 換成 poiId（若是備選則與正選互換）。需要 trips:write。',
    input: z.object({ tripId, entryId, poiId, entryPoisVersion }),
    handler: h(entryMasterPatch),
    call: (a) => ({
      method: 'PATCH', path: `/api/trips/${seg(a.tripId)}/entries/${a.entryId}/master`, params: { id: a.tripId, eid: String(a.entryId) },
      body: { poiId: a.poiId, entryPoisVersion: a.entryPoisVersion },
    }),
  }),
  defineTool({
    name: 'setEntryPoi', title: '重設正選 POI', scope: 'trips:write',
    description: '把行程項目的正選 POI 換成既有的 poiId，或依 poi（通常來自 poiSearch）建立後換上。需要 trips:write。',
    input: z.object({ tripId, entryId, poiId: poiId.optional(), poi: poiPayload.optional(), entryPoisVersion }),
    handler: h(entryPoiIdPut),
    call: (a) => ({
      method: 'PUT', path: `/api/trips/${seg(a.tripId)}/entries/${a.entryId}/poi-id`, params: { id: a.tripId, eid: String(a.entryId) },
      body: { ...(a.poiId !== undefined ? { poiId: a.poiId } : a.poi), entryPoisVersion: a.entryPoisVersion },
    }),
  }),
  defineTool({
    name: 'reorderAlternates', title: '重排備選 POI', scope: 'trips:write',
    description: '重新排序行程項目下的備選 POI（order 為備選的 poiId，依新順序）。需要 trips:write。',
    input: z.object({ tripId, entryId, order: z.array(poiId).max(50), entryPoisVersion }),
    handler: h(alternatesReorderPatch),
    call: (a) => ({
      method: 'PATCH', path: `/api/trips/${seg(a.tripId)}/entries/${a.entryId}/alternates/reorder`, params: { id: a.tripId, eid: String(a.entryId) },
      body: { order: a.order, entryPoisVersion: a.entryPoisVersion },
    }),
  }),
  defineTool({
    name: 'patchEntryPoi', title: '修改行程項目的 POI 備註與訂位', scope: 'trips:write',
    description: '修改某個行程項目底下一個 POI（正選或備選）的備註、訂位文字、訂位連結或分類，只影響這個行程。改分類後 poiId 可能改變，以回應為準。這些內容會跟著行程公開；訂位代號等私人資訊請寫在預訂筆記（addReservation）。需要 trips:write。',
    input: z.strictObject({
      tripId, entryId, poiId,
      note: z.string().max(1000).nullable().optional().describe('null＝清除'),
      reservation: z.string().max(500).nullable().optional().describe('訂位說明文字；null＝清除'),
      reservationUrl: z.string().max(500).nullable().optional().describe('http／https 訂位連結；null＝清除'),
      type: z.enum(POI_TYPE_WHITELIST).optional().describe('分類'),
      expectedVersion: z.number().int().min(0).optional().describe('樂觀鎖版本（getEntry／getDay 裡這個 POI 的 version）；不符回 STALE_ENTRY'),
    }),
    handler: h(entryPoiPatch),
    call: ({ tripId: id, entryId: eid, poiId: pid, reservationUrl, type, ...rest }) => ({
      method: 'PATCH', path: `/api/trips/${seg(id)}/entries/${eid}/pois/${pid}`, params: { id, eid: String(eid), poiId: String(pid) },
      body: { ...rest, ...(reservationUrl !== undefined ? { reservation_url: reservationUrl } : {}), ...(type !== undefined ? { poi_type: type } : {}) },
    }),
  }),
  defineTool({
    name: 'patchDay', title: '修改當日標題', scope: 'trips:write',
    description: '修改某一天的標題（空字串＝清除）。改日期用 shiftTripDates，增刪天用 addDay／deleteDay；飯店是一般行程項目，用 addEntry 加入。需要 trips:write。',
    input: z.strictObject({
      tripId, dayNum, label: z.string().max(MAX_DAY_LABEL_LEN),
      expectedVersion: z.number().int().min(0).optional().describe('樂觀鎖版本（listDays／getDay 裡這一天的 version）；不符回 STALE_ENTRY'),
    }),
    handler: h(daysNumPatch),
    call: ({ tripId: id, dayNum: n, ...body }) => ({ method: 'PATCH', path: `/api/trips/${seg(id)}/days/${n}`, params: { id, num: String(n) }, body }),
  }),
  defineTool({
    name: 'addDay', title: '新增一天', scope: 'trips:write',
    description: '在行程最前（start）、最後（end）或指定日期（insert，要給 date）新增空白的一天；後面的天會順移 dayNum。需要 trips:write。',
    input: z.strictObject({
      tripId, position: z.enum(['start', 'end', 'insert']), date: isoDate.optional().describe('position=insert 時必填，不可與既有日期重複'), expectedVersion: tripVersion,
    }),
    handler: h(daysPost),
    call: ({ tripId: id, ...body }) => ({ method: 'POST', path: `/api/trips/${seg(id)}/days`, params: { id }, body }),
  }),
  defineTool({
    name: 'shiftTripDates', title: '平移行程日期', scope: 'trips:write',
    description: '把整個行程平移到新的出發日，各天間隔不變。行程筆記（航班、住宿、預訂）與支出的日期不會跟著改，需要另外更新。需要 trips:write。',
    input: z.strictObject({ tripId, startDate: isoDate.describe('新的第 1 天日期'), expectedVersion: tripVersion }),
    handler: h(daysShiftPost),
    call: ({ tripId: id, ...body }) => ({ method: 'POST', path: `/api/trips/${seg(id)}/days/shift`, params: { id }, body }),
  }),
  defineTool({
    name: 'updateTrip', title: '修改行程資料', scope: 'trips:write',
    description: '修改行程的標題、說明、國家、目的地或語言（只帶要改的欄位）。destinations 是整份取代，要保留的目的地也要一起給。公開與否用 setTripPublished。需要 trips:write。',
    input: z.strictObject({
      tripId,
      title: z.string().min(1).max(200).optional(),
      description: z.string().max(2000).optional(),
      countries: z.string().max(100).optional().describe('ISO 3166-1 alpha-2 國家代碼，多個以逗號分隔；空字串＝清除'),
      destinations: z.array(destinationInput).max(30).optional(),
      lang: z.enum(['zh-TW', 'en', 'ja']).optional(),
      expectedVersion: tripVersion,
    }),
    handler: h(tripPut),
    call: ({ tripId: id, ...body }) => ({ method: 'PUT', path: `/api/trips/${seg(id)}`, params: { id }, body }),
  }),
  defineTool({
    name: 'patchTravel', title: '修改交通段', scope: 'trips:write',
    description: `修改某個行程項目到同一天下一個項目的交通。給 min 會鎖定分鐘數，recomputeTravel 不會覆蓋；auto=true 恢復自動計算；samePlace=true 標為同一地點、免交通。距離由系統計算。desc 寫班次等說明（例如「10:05 特急」，最多 ${MAX_SEGMENT_DESCRIPTION_LEN} 字），會跟著行程公開，訂位代號請寫在預訂筆記。需要 trips:write。`,
    input: z.strictObject({
      tripId, entryId: entryId.describe('出發的行程項目 id'),
      type: z.enum(['car', 'walk', 'transit']).optional(),
      submode: z.string().max(20).nullable().optional().describe('type=transit 的細分：monorail、bus、metro、train、hsr 或自由文字'),
      min: z.number().int().min(1).max(1440).optional().describe('分鐘數（手動鎖定）'),
      auto: z.literal(true).optional().describe('恢復自動計算；不能與 min 同時給'),
      samePlace: z.literal(true).optional().describe('同一地點、免交通；不能與 type、submode、min、auto 同時給'),
      desc: z.string().max(MAX_SEGMENT_DESCRIPTION_LEN).nullable().optional().describe('交通說明；null＝清除，沒帶＝保留'),
      expectedVersion: z.number().int().min(0).optional().describe('樂觀鎖版本（getDay 裡 travel.version）；不符回 STALE_ENTRY'),
    }),
    handler: h(segmentWrite),
    call: async ({ tripId: id, entryId: eid, type, submode, min, auto, samePlace, desc, expectedVersion: expected }, caller): Promise<HandlerCall> => {
      const changesRoute = type !== undefined || submode !== undefined || min !== undefined || auto === true;
      if (min !== undefined && auto) throw new AppError('DATA_VALIDATION', 'min 與 auto 不能同時給');
      if (samePlace && changesRoute) throw new AppError('DATA_VALIDATION', 'samePlace 不能與 type、submode、min、auto 同時給');
      if (!samePlace && !changesRoute && desc === undefined) throw new AppError('DATA_VALIDATION', '沒有要修改的欄位');
      const { nextId, travel } = await currentTravel(caller, id, eid);
      if (!travel && expected !== undefined) throw new AppError('STALE_ENTRY', '交通段已不存在，請重新讀取');
      const body: Record<string, unknown> = { ...(desc !== undefined ? { description: desc } : {}) };
      if (samePlace) body.noTravel = true;
      else if (changesRoute || !travel) {
        const mode = type ?? (submode ? 'transit' : travel?.type);
        if (!mode) throw new AppError('DATA_VALIDATION', '這一段還沒有交通方式，請一起給 type');
        const keepMin = !auto && min === undefined && travel?.source === 'manual' && mode === travel.type ? travel.min : undefined;
        body.mode = TRAVEL_MODES[mode as keyof typeof TRAVEL_MODES];
        if (submode !== undefined) body.submode = submode;
        if (min !== undefined || keepMin) body.min = min ?? keepMin;
      }
      if (!travel) {
        return { method: 'POST', path: `/api/trips/${seg(id)}/segments`, params: { id }, body: { ...body, from_entry_id: eid, to_entry_id: nextId } };
      }
      return {
        method: 'PATCH', path: `/api/trips/${seg(id)}/segments/${travel.segmentId}`, params: { id, sid: String(travel.segmentId) },
        body: { ...body, ...(expected !== undefined ? { expectedVersion: expected } : {}) },
      };
    },
  }),
  defineTool({
    name: 'recomputeTravel', title: '重算交通', scope: 'trips:write',
    description: '調整行程項目後，重算指定那一天（或 all）的移動時間與距離。每次最多算 30 段；回應有 nextFrom 代表還沒算完，用同樣的 day 加上 from=nextFrom 再呼叫，直到回應沒有 nextFrom。需要 trips:write。',
    input: z.object({ tripId, day: z.union([dayNum, z.literal('all')]), from: z.string().regex(/^\d+-\d+$/).optional() }),
    handler: h(recomputePost),
    call: (a) => ({ method: 'POST', path: `/api/trips/${seg(a.tripId)}/recompute-travel`, params: { id: a.tripId }, query: { day: a.day, from: a.from } }),
  }),
  defineTool({
    name: 'patchPoi', title: '更新 POI', scope: 'trips:write',
    description: '更新 POI 可查證的事實（地址、電話、營業時間、座標等；POI 必須屬於該行程，資料應來自 poiSearch／enrichPoi）。POI 由所有行程共用；備註、訂位與分類用 patchEntryPoi，名稱不對代表掛錯 POI，用 setEntryPoi 更換。需要 trips:write。',
    input: z.object({
      tripId, poiId,
      fields: z.strictObject({
        address: z.string().max(500).nullable().optional(),
        phone: z.string().max(50).nullable().optional(),
        email: z.string().max(200).nullable().optional(),
        website: z.string().max(500).nullable().optional(),
        hours: z.string().max(2000).nullable().optional(),
        rating: z.number().min(0).max(5).nullable().optional(),
        price: z.string().max(100).nullable().optional(),
        category: z.string().max(100).nullable().optional(),
        lat: z.number().min(-90).max(90).nullable().optional(),
        lng: z.number().min(-180).max(180).nullable().optional(),
        country: z.string().max(10).nullable().optional(),
        place_id: z.string().max(300).nullable().optional(),
      }),
    }),
    handler: h(poisPatch),
    call: (a) => ({ method: 'PATCH', path: `/api/pois/${a.poiId}`, params: { id: String(a.poiId) }, body: { ...a.fields, tripId: a.tripId } }),
  }),
  defineTool({
    name: 'enrichPoi', title: '補齊 POI 資料', scope: 'trips:write',
    description: '以 Google Place Details 補齊 POI 的評分、營業狀態、營業時間（POI 必須屬於該行程且已有 place_id）。需要 trips:write。',
    input: z.object({ tripId, poiId }),
    handler: h(poisEnrichPost),
    call: (a) => ({ method: 'POST', path: `/api/pois/${a.poiId}/enrich`, params: { id: String(a.poiId) }, query: { tripId: a.tripId } }),
  }),
  defineTool({
    name: 'saveHealthReport', title: '寫入行程健檢報告', scope: 'trips:write',
    description: '把你對行程的健檢結果寫回 Tripline，取代該行程目前的健檢報告，web／App 健檢頁立即顯示；報告會標示由哪個 Bot 產生。準則與 findings 格式見 prompt healthCheckTrip；沒有問題傳 findings: []。任何一項格式不合格整份都不寫入。需要 trips:write，且你在該行程是擁有者或成員。',
    input: z.object({ tripId, findings: healthFindingsSchema.describe('健檢結果（格式見 prompt healthCheckTrip）') }),
    handler: h(healthCheckPut),
    call: (a) => ({ method: 'PUT', path: `/api/trips/${seg(a.tripId)}/health-check`, params: { id: a.tripId }, body: { findings: a.findings } }),
  }),

  // ── 行程筆記（新增、修改：trips:write；刪除：trips:delete）──
  ...NOTE_SECTIONS.flatMap(noteTools),
  ...EXPENSE_WRITE_TOOLS,

  // ── 建立與封存行程（trips:write）── 建立類只接受行程範圍為「全部行程」的憑證（新行程不在指定行程範圍內）
  defineTool({
    name: 'createTrip', title: '建立行程', scope: 'trips:write',
    description: '建立新的空白行程（依起訖日期建立每一天），你是擁有者；回傳的 tripId 給其他工具使用。需要 trips:write，且存取權杖的行程範圍必須是「全部行程」。',
    input: z.object({
      name: z.string().min(1).max(200),
      startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('YYYY-MM-DD'),
      endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('YYYY-MM-DD（最多 30 天）'),
      title: z.string().max(200).optional(),
      description: z.string().max(2000).optional(),
      countries: z.string().max(100).optional().describe('ISO 3166-1 alpha-2 國家代碼，多個以逗號分隔（如 JP,KR）；必須在 GET /api/currencies 的國家清單內；沒給就留空'),
      lang: z.enum(['zh-TW', 'en', 'ja']).optional(),
      destinations: z.array(destinationInput).max(30).optional(),
    }),
    handler: h(tripsPost),
    call: (a) => ({ method: 'POST', path: '/api/trips', body: a }),
  }),

  defineTool({
    name: 'importTrip', title: '匯入行程', scope: 'trips:write',
    description: '以 Tripline 匯出的行程 JSON（schemaVersion、meta、days、segments、notes）建立新行程，你是擁有者（上限 512KB）。需要 trips:write，且存取權杖的行程範圍必須是「全部行程」。',
    input: z.object({ data: z.record(z.string(), z.unknown()).describe('匯出檔的完整 JSON 物件') }),
    handler: h(tripsImportPost),
    call: (a) => ({ method: 'POST', path: '/api/trips/import', body: a.data }),
  }),

  defineTool({
    name: 'cloneSharedTrip', title: '從分享連結複製行程', scope: 'trips:write',
    description: '把別人分享的行程（分享連結 /s/<token> 的 token）複製成你自己的新行程（只複製分享頁公開的內容）。需要 trips:write，且存取權杖的行程範圍必須是「全部行程」。',
    input: z.object({ shareToken: z.string().min(1).max(200).describe('分享連結 /s/<token> 的 token') }),
    handler: h(shareClonePost),
    call: (a) => ({ method: 'POST', path: `/api/share/${seg(a.shareToken)}/clone`, params: { token: a.shareToken } }),
  }),

  defineTool({
    name: 'archiveTrip', title: '封存行程', scope: 'trips:write',
    description: '封存行程（只改變行程列表的分類，成員與分享連結不受影響，可用 unarchiveTrip 取消）。需要 trips:write，且只有行程擁有者能用。',
    input: z.object({ tripId }),
    handler: h(archivePut),
    call: (a) => ({ method: 'PUT', path: `/api/trips/${seg(a.tripId)}/archive`, params: { id: a.tripId } }),
  }),
  defineTool({
    name: 'unarchiveTrip', title: '取消封存行程', scope: 'trips:write',
    description: '取消封存行程。需要 trips:write，且只有行程擁有者能用。',
    input: z.object({ tripId }),
    handler: h(archiveDelete),
    call: (a) => ({ method: 'DELETE', path: `/api/trips/${seg(a.tripId)}/archive`, params: { id: a.tripId } }),
  }),

  // ── 刪除（trips:delete）──
  defineTool({
    name: 'deleteEntry', title: '刪除行程項目', scope: 'trips:delete', destructive: true,
    description: '刪除行程項目（連同它的正選與備選 POI）。需要 trips:delete，且你在該行程是擁有者或成員。',
    input: z.object({ tripId, entryId }),
    handler: h(entryDelete),
    call: (a) => ({ method: 'DELETE', path: `/api/trips/${seg(a.tripId)}/entries/${a.entryId}`, params: { id: a.tripId, eid: String(a.entryId) } }),
  }),
  defineTool({
    name: 'deleteDay', title: '刪除一天', scope: 'trips:delete', destructive: true,
    description: '刪除某一天，連同當天所有行程項目，無法復原；後面的天 dayNum 順移，日期不變。行程至少要保留 1 天。刪除前請先跟使用者確認，並帶 expectedVersion 避免刪錯天。需要 trips:delete。',
    input: z.strictObject({ tripId, dayNum, expectedVersion: tripVersion }),
    handler: h(daysNumDelete),
    call: (a) => ({ method: 'DELETE', path: `/api/trips/${seg(a.tripId)}/days/${a.dayNum}`, params: { id: a.tripId, num: String(a.dayNum) }, query: { expectedVersion: a.expectedVersion } }),
  }),
  defineTool({
    name: 'removeAlternate', title: '移除備選 POI', scope: 'trips:delete', destructive: true,
    description: '移除行程項目下的一個備選 POI（不能移除正選；要刪正選請用 deleteEntry 刪整個行程項目）。需要 trips:delete，且你在該行程是擁有者或成員。',
    input: z.object({ tripId, entryId, poiId, entryPoisVersion }),
    handler: h(alternateDelete),
    call: (a) => ({
      method: 'DELETE', path: `/api/trips/${seg(a.tripId)}/entries/${a.entryId}/alternates/${a.poiId}`,
      params: { id: a.tripId, eid: String(a.entryId), poiId: String(a.poiId) }, query: { entryPoisVersion: a.entryPoisVersion },
    }),
  }),
  defineTool({
    name: 'deleteTrip', title: '刪除行程', scope: 'trips:delete', destructive: true,
    description: '刪除整個行程（所有天、行程項目、筆記、成員都會一起刪除，無法復原）。需要 trips:delete，且只有行程擁有者能刪。',
    input: z.object({ tripId }),
    handler: h(tripDelete),
    call: (a) => ({ method: 'DELETE', path: `/api/trips/${seg(a.tripId)}`, params: { id: a.tripId } }),
  }),

  // ── 管理（trips:manage）── 成員與邀請：只有擁有者；分享連結：擁有者或成員
  defineTool({
    name: 'listMembers', title: '行程成員', scope: 'trips:manage', readOnly: true, wrapKey: 'members',
    description: '列出行程的成員與角色（owner／member／viewer；id 給 updateMemberRole／removeMember 用）。需要 trips:manage，且只有行程擁有者能用。',
    input: z.object({ tripId }),
    handler: h(permissionsGet),
    call: (a) => ({ method: 'GET', path: '/api/permissions', query: { tripId: a.tripId } }),
  }),
  defineTool({
    name: 'inviteMember', title: '邀請成員', scope: 'trips:manage',
    description: '以 email 邀請成員加入行程（已註冊者直接加入並寄通知，未註冊者寄邀請信）。role 為 member（可編輯）或 viewer（唯讀）。需要 trips:manage，且只有行程擁有者能用。',
    input: z.object({ tripId, email: z.string().email().max(254), role: z.enum(['member', 'viewer']).optional() }),
    handler: h(permissionsPost),
    call: (a) => ({ method: 'POST', path: '/api/permissions', body: { tripId: a.tripId, email: a.email, role: a.role } }),
  }),
  defineTool({
    name: 'updateMemberRole', title: '修改成員角色', scope: 'trips:manage',
    description: '把成員的角色改成 member 或 viewer（不能改擁有者）。permissionId 來自 listMembers。需要 trips:manage，且只有行程擁有者能用。',
    input: z.object({ permissionId: z.number().int().positive().describe('listMembers 的 id'), role: z.enum(['member', 'viewer']) }),
    handler: h(permissionPatch),
    call: (a) => ({ method: 'PATCH', path: `/api/permissions/${a.permissionId}`, params: { id: String(a.permissionId) }, body: { role: a.role } }),
  }),
  defineTool({
    name: 'removeMember', title: '移除成員', scope: 'trips:manage', destructive: true,
    description: '把成員移出行程（不能移除擁有者）。permissionId 來自 listMembers。需要 trips:manage，且只有行程擁有者能用。',
    input: z.object({ permissionId: z.number().int().positive().describe('listMembers 的 id') }),
    handler: h(permissionDelete),
    call: (a) => ({ method: 'DELETE', path: `/api/permissions/${a.permissionId}`, params: { id: String(a.permissionId) } }),
  }),
  defineTool({
    name: 'listInvitations', title: '待接受的邀請', scope: 'trips:manage', readOnly: true,
    description: '列出行程尚未被接受的邀請。需要 trips:manage，且只有行程擁有者能用。',
    input: z.object({ tripId }),
    handler: h(invitationsGet),
    call: (a) => ({ method: 'GET', path: '/api/invitations', query: { tripId: a.tripId } }),
  }),
  defineTool({
    name: 'revokeInvitation', title: '撤銷邀請', scope: 'trips:manage', destructive: true,
    description: '撤銷寄給某個 email、尚未被接受的邀請。需要 trips:manage，且只有行程擁有者能用。',
    input: z.object({ tripId, email: z.string().email().max(254) }),
    handler: h(invitationsRevokePost),
    call: (a) => ({ method: 'POST', path: '/api/invitations/revoke', body: { tripId: a.tripId, email: a.email } }),
  }),
  defineTool({
    name: 'setTripPublished', title: '公開或取消公開行程', scope: 'trips:manage',
    description: 'published=true 後，任何人不用登入就能看到整個行程，包括每個項目的備註與訂位說明（行程筆記不公開）。公開前請先跟使用者確認。需要 trips:manage。',
    input: z.strictObject({ tripId, published: z.boolean(), expectedVersion: tripVersion }),
    handler: h(tripPut),
    call: (a) => ({
      method: 'PUT', path: `/api/trips/${seg(a.tripId)}`, params: { id: a.tripId },
      body: { published: a.published ? 1 : 0, ...(a.expectedVersion !== undefined ? { expectedVersion: a.expectedVersion } : {}) },
    }),
  }),
  defineTool({
    name: 'listShares', title: '分享連結列表', scope: 'trips:manage', readOnly: true,
    description: '列出行程的公開分享連結（不含連結本身的 token）。需要 trips:manage，且你在該行程是擁有者或成員。',
    input: z.object({ tripId }),
    handler: h(sharesGet),
    call: (a) => ({ method: 'GET', path: `/api/trips/${seg(a.tripId)}/shares`, params: { id: a.tripId } }),
  }),
  defineTool({
    name: 'createShare', title: '建立分享連結', scope: 'trips:manage',
    description: '建立行程的公開分享連結（拿到連結的任何人都能看）；網址只在這次回傳。需要 trips:manage，且你在該行程是擁有者或成員。',
    input: z.object({ tripId, ...shareFields }),
    handler: h(sharesPost),
    call: ({ tripId: id, ...body }) => ({ method: 'POST', path: `/api/trips/${seg(id)}/shares`, params: { id }, body }),
  }),
  defineTool({
    name: 'updateShare', title: '修改分享連結', scope: 'trips:manage',
    description: '修改分享連結：action=update 改名稱／公開區塊／到期／匿名；revoke 關閉連結；rotate 換新網址（舊網址失效，新網址只在這次回傳）。需要 trips:manage，且你在該行程是擁有者或成員。',
    input: z.object({ tripId, shareId, action: z.enum(['update', 'revoke', 'rotate']), ...shareFields }),
    handler: h(sharePatch),
    call: ({ tripId: id, shareId: sid, ...body }) => ({ method: 'PATCH', path: `/api/trips/${seg(id)}/shares/${sid}`, params: { id, shareId: String(sid) }, body }),
  }),
  defineTool({
    name: 'deleteShare', title: '刪除分享連結', scope: 'trips:manage', destructive: true,
    description: '刪除分享連結（連同瀏覽統計）。只想讓連結失效請用 updateShare action=revoke。需要 trips:manage，且你在該行程是擁有者或成員。',
    input: z.object({ tripId, shareId }),
    handler: h(shareDelete),
    call: (a) => ({ method: 'DELETE', path: `/api/trips/${seg(a.tripId)}/shares/${a.shareId}`, params: { id: a.tripId, shareId: String(a.shareId) } }),
  }),

  // ── 收藏（favorites:read／favorites:write）── 使用者自己的 POI 收藏，不屬於任何行程
  defineTool({
    name: 'listFavorites', title: '我的收藏', scope: 'favorites:read', wrapKey: 'favorites',
    description: '列出使用者收藏的 POI（含用在哪些行程；只列存取權杖行程範圍內的行程）。需要 favorites:read。',
    input: z.object({}),
    handler: h(favoritesGet),
    call: () => ({ method: 'GET', path: '/api/poi-favorites' }),
  }),
  defineTool({
    name: 'addFavorite', title: '加入收藏', scope: 'favorites:write',
    description: '把 POI 加入使用者的收藏（poiId 來自 getDay／getEntry）。需要 favorites:write。',
    input: z.object({ poiId, note: z.string().max(1000).optional() }),
    handler: h(favoritesPost),
    call: (a) => ({ method: 'POST', path: '/api/poi-favorites', body: { poiId: a.poiId, note: a.note } }),
  }),
  defineTool({
    name: 'removeFavorite', title: '取消收藏', scope: 'favorites:write', destructive: true,
    description: '取消一筆收藏（favoriteId 來自 listFavorites 的 id）。需要 favorites:write。',
    input: z.object({ favoriteId: z.number().int().positive().describe('listFavorites 的 id') }),
    handler: h(favoriteDelete),
    call: (a) => ({ method: 'DELETE', path: `/api/poi-favorites/${a.favoriteId}`, params: { id: String(a.favoriteId) } }),
  }),
  defineTool({
    name: 'addFavoriteToTrip', title: '把收藏加入行程', scope: 'trips:write',
    description: '把一筆收藏加入行程某一天的指定時段（時段重疊回 CONFLICT）。需要 trips:write 與 favorites:read，且你在該行程是擁有者或成員。',
    input: z.object({ favoriteId: z.number().int().positive().describe('listFavorites 的 id'), tripId, dayNum, startTime: hhmm, endTime: hhmm }),
    handler: h(favoriteAddToTripPost),
    call: ({ favoriteId, ...body }) => ({ method: 'POST', path: `/api/poi-favorites/${favoriteId}/add-to-trip`, params: { id: String(favoriteId) }, body }),
  }),
];

/** 每個工具需要的存取範圍（/mcp 對 MCP OAuth token 回 403 insufficient_scope 時用，#113；工具內仍各自檢查）。 */
export const MCP_TOOL_SCOPES: Record<string, AccessScope> = Object.fromEntries(TOOLS.map((t) => [t.name, t.scope]));

// ── 執行 ─────────────────────────────────────────────────────────────────────
type ToolResult = { isError?: boolean; content: Array<{ type: 'text'; text: string }>; structuredContent?: Record<string, unknown> };

const toolError = (text: string): ToolResult => ({ isError: true, content: [{ type: 'text', text }] });

async function errorFrom(res: Response): Promise<ToolResult> {
  let code = 'SYS_INTERNAL';
  let message = '';
  try {
    const body = (await res.json()) as { error?: { code?: string; message?: string; detail?: string } };
    if (typeof body.error === 'object' && body.error) {
      code = body.error.code ?? code;
      message = [body.error.message, body.error.detail].filter(Boolean).join('：');
    }
  } catch { /* 非 JSON：只回狀態碼 */ }
  const retryAfter = res.headers.get('Retry-After');
  return toolError(`${code}（HTTP ${res.status}）${message ? ` ${message}` : ''}${retryAfter ? `；${retryAfter} 秒後再試` : ''}`);
}

export async function runTool(tool: RestTool<z.ZodObject<z.ZodRawShape>>, caller: McpCallerContext, args: Record<string, unknown>): Promise<ToolResult> {
  if (!hasTripScope(caller.auth, tool.scope)) return toolError(`存取範圍不足：需要 ${tool.scope}`);
  let call: HandlerCall;
  try {
    call = await tool.call(args, caller);
  } catch (err) {
    if (err instanceof HandlerFailure) return errorFrom(err.res);
    if (err instanceof AppError) return errorFrom(errorResponse(err));
    throw err;
  }
  const res = await callHandler(tool.handler, caller, call);
  if (!res.ok) return errorFrom(res);
  const raw: unknown = res.status === 204 ? {} : await res.json();
  const data = presentToolOutput(tool.name, caller, tool.derive ? tool.derive(raw, args) : raw);
  const structured = data !== null && typeof data === 'object' && !Array.isArray(data)
    ? (data as Record<string, unknown>)
    : { [tool.wrapKey ?? 'items']: data };
  return { structuredContent: structured, content: [{ type: 'text', text: JSON.stringify(structured) }] };
}

function callerFrom(ctx: McpRequestContext): McpCallerContext {
  const caller = ctx.authInfo?.extra?.caller as McpCallerContext | undefined;
  // /mcp 路由一定會帶；沒帶代表接線錯誤，fail closed
  if (!caller) throw new Error('mcp: missing caller context');
  return caller;
}

export function createTriplineMcpServer(ctx: McpRequestContext): McpServer {
  const caller = callerFrom(ctx);
  const server = new McpServer(MCP_SERVER_INFO);
  for (const tool of TOOLS) {
    const readOnly = tool.readOnly ?? tool.scope.endsWith(':read');
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.input,
        annotations: { readOnlyHint: readOnly, destructiveHint: readOnly ? undefined : tool.destructive === true, openWorldHint: false },
      },
      (args: Record<string, unknown>) => runTool(tool, caller, args),
    );
  }
  server.registerPrompt(
    'healthCheckTrip',
    {
      title: '健檢這個行程',
      description: '健檢準則與 findings 格式：讀完行程、依準則檢查，再用 saveHealthReport 寫回。Tripline 不會因此執行任何東西。',
      argsSchema: z.object({ tripId: z.string().min(1).max(100).describe('要健檢的行程 id（listMyTrips 的 tripId）') }),
    },
    ({ tripId: id }) => ({
      messages: [{ role: 'user' as const, content: { type: 'text' as const, text: healthCheckPromptText(id) } }],
    }),
  );
  server.registerPrompt(
    NOTES_PROMPT.name,
    { title: NOTES_PROMPT.title, description: NOTES_PROMPT.description },
    () => ({ messages: [{ role: 'user' as const, content: { type: 'text' as const, text: NOTES_PROMPT.text } }] }),
  );
  return server;
}
