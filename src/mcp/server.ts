/**
 * 公開 MCP 的工具定義（ADR-0014）。每個請求由 createMcpHandler 呼叫 factory 建一個新的 McpServer（stateless）。
 *
 * 工具一律以呼叫者的 AuthData（委派憑證）轉呼叫既有 REST handler（見 call-handler.ts），沿用 handler 裡全部的
 * 權限檢查（存取範圍、行程範圍、成員角色、AI 資料同意）；不直接查表，避免漏掉 handler 內的檢查。
 * 工具入口另外先檢查存取範圍：有些 handler 本身是公開端點（poi-search），不會自己檢查。
 *
 * 範圍（#109）：讀取（trips:read）與寫入（trips:write）。刪除、trips:manage、收藏類工具在 #110。
 */
import { McpServer, type McpRequestContext } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { NOTE_AI_DOC_TYPES } from '../lib/note-ai';
import { hasTripScope, type AccessScope } from '../lib/permissions';
import { onRequestGet as myTripsGet } from '../routes/handlers/my-trips';
import { onRequestGet as poiSearchGet } from '../routes/handlers/poi-search';
import { onRequestPatch as poisPatch } from '../routes/handlers/pois/@id';
import { onRequestPost as poisEnrichPost } from '../routes/handlers/pois/@id/enrich';
import { onRequestGet as requestsGet, onRequestPost as requestsPost } from '../routes/handlers/requests';
import { onRequestGet as tripGet } from '../routes/handlers/trips/@id';
import { onRequestGet as daysGet } from '../routes/handlers/trips/@id/days';
import { onRequestGet as daysNumGet } from '../routes/handlers/trips/@id/days/@num';
import { onRequestPost as daysNumEntriesPost } from '../routes/handlers/trips/@id/days/@num/entries';
import { onRequestGet as entryGet, onRequestPatch as entryPatch } from '../routes/handlers/trips/@id/entries/@eid';
import { onRequestPost as alternatesPost } from '../routes/handlers/trips/@id/entries/@eid/alternates';
import { onRequestPatch as alternatesReorderPatch } from '../routes/handlers/trips/@id/entries/@eid/alternates/reorder';
import { onRequestPatch as entryMasterPatch } from '../routes/handlers/trips/@id/entries/@eid/master';
import { onRequestPut as entryPoiIdPut } from '../routes/handlers/trips/@id/entries/@eid/poi-id';
import { onRequestGet as healthCheckGet, onRequestPost as healthCheckPost } from '../routes/handlers/trips/@id/health-check';
import { onRequestGet as notesAggregateGet } from '../routes/handlers/trips/@id/notes';
import { onRequestPost as notesGeneratePost } from '../routes/handlers/trips/@id/notes/@type/generate';
import { onRequestPost as recomputePost } from '../routes/handlers/trips/@id/recompute-travel';
import { callHandler, type HandlerCall, type LegacyHandlerFn, type McpCallerContext } from './call-handler';
import { presentToolOutput } from './output';

export type { McpCallerContext } from './call-handler';

export const MCP_SERVER_INFO = { name: 'tripline', version: '0.2.0' } as const;

// ── 共用的輸入欄位 ────────────────────────────────────────────────────────────
const tripId = z.string().min(1).max(100).describe('行程 id（listMyTrips 的 tripId）');
const dayNum = z.number().int().min(1).max(365).describe('第幾天（從 1 開始）');
const entryId = z.number().int().positive().describe('行程項目 id（getDay 的 timeline[].id）');
const poiId = z.number().int().positive().describe('POI id');
const entryPoisVersion = z.string().max(100).optional().describe('樂觀鎖版本（getEntry／getDay 回傳的 entryPoisVersion）；不符回 STALE_ENTRY');
const hhmm = z.string().regex(/^\d{2}:\d{2}$/).describe('HH:MM');
const poiPayload = z.object({
  name: z.string().min(1).max(200),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  type: z.string().max(30).optional(),
  category: z.string().max(100).optional(),
  address: z.string().max(500).optional(),
  rating: z.number().min(0).max(5).optional(),
  country: z.string().max(10).optional(),
  place_id: z.string().max(300).optional(),
  source: z.string().max(30).optional(),
}).describe('新 POI（通常來自 poiSearch 的結果）；以座標 find-or-create');

/** 路徑片段一律編碼（tripId 等字串不能改變路徑結構）。 */
const seg = (v: string | number) => encodeURIComponent(String(v));

// ── 工具定義 ─────────────────────────────────────────────────────────────────
interface RestTool<S extends z.ZodObject<z.ZodRawShape>> {
  name: string;
  title: string;
  description: string;
  scope: Extract<AccessScope, 'trips:read' | 'trips:write'>;
  input: S;
  handler: LegacyHandlerFn;
  call: (args: z.infer<S>) => HandlerCall;
  /** handler 回陣列時包成物件（structuredContent 必須是物件）；預設包成 `{ items }`。 */
  wrapKey?: string;
  destructive?: boolean;
}

const defineTool = <S extends z.ZodObject<z.ZodRawShape>>(t: RestTool<S>) => t as unknown as RestTool<z.ZodObject<z.ZodRawShape>>;
const h = (fn: unknown) => fn as LegacyHandlerFn;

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
    description: '讀取行程某一天的完整內容（飯店與 timeline，含每個行程項目的 POI）。需要 trips:read。',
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
    name: 'listRequests', title: '旅伴請求列表', scope: 'trips:read',
    description: '列出行程的 AI 請求（新到舊）。需要 trips:read。',
    input: z.object({
      tripId,
      status: z.enum(['open', 'processing', 'completed', 'failed']).optional(),
      limit: z.number().int().min(1).max(50).optional(),
    }),
    handler: h(requestsGet),
    call: (a) => ({ method: 'GET', path: '/api/requests', query: { tripId: a.tripId, status: a.status, limit: a.limit ?? 20 } }),
  }),
  defineTool({
    name: 'getHealthCheck', title: '行程健檢結果', scope: 'trips:read',
    description: '讀取行程最近一次 AI 健檢的結果。需要 trips:read。',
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
      rating: z.number().min(0).max(5).optional(),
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
    name: 'recomputeTravel', title: '重算交通', scope: 'trips:write',
    description: '調整行程項目後，重算指定那一天（或 all）的移動時間與距離。需要 trips:write。',
    input: z.object({ tripId, day: z.union([dayNum, z.literal('all')]) }),
    handler: h(recomputePost),
    call: (a) => ({ method: 'POST', path: `/api/trips/${seg(a.tripId)}/recompute-travel`, params: { id: a.tripId }, query: { day: a.day } }),
  }),
  defineTool({
    name: 'patchPoi', title: '更新 POI', scope: 'trips:write',
    description: '更新 POI 的資料（POI 必須屬於該行程；資料應來自 poiSearch／enrichPoi）。需要 trips:write。',
    input: z.object({
      tripId, poiId,
      fields: z.object({
        name: z.string().min(1).max(200).optional(),
        description: z.string().max(2000).nullable().optional(),
        note: z.string().max(2000).nullable().optional(),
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
    name: 'createRequest', title: '送出 AI 請求', scope: 'trips:write',
    description: '對行程送出一則請求，由 Tripline 的 AI 處理（行程擁有者需已同意 AI 資料處理）。需要 trips:write。',
    input: z.object({ tripId, message: z.string().min(1).max(4000) }),
    handler: h(requestsPost),
    call: (a) => ({ method: 'POST', path: '/api/requests', body: { tripId: a.tripId, message: a.message } }),
  }),
  defineTool({
    name: 'runHealthCheck', title: '觸發行程健檢', scope: 'trips:write',
    description: '觸發 AI 行程健檢（行程擁有者需已同意 AI 資料處理），結果用 getHealthCheck 讀取。需要 trips:write。',
    input: z.object({ tripId }),
    handler: h(healthCheckPost),
    call: (a) => ({ method: 'POST', path: `/api/trips/${seg(a.tripId)}/health-check`, params: { id: a.tripId } }),
  }),
  defineTool({
    name: 'generateNotes', title: 'AI 生成行程筆記', scope: 'trips:write',
    description: '由 AI 生成行程筆記（住宿提醒、旅遊須知、緊急聯絡；行程擁有者需已同意 AI 資料處理）。需要 trips:write。',
    input: z.object({ tripId, type: z.enum(NOTE_AI_DOC_TYPES) }),
    handler: h(notesGeneratePost),
    call: (a) => ({ method: 'POST', path: `/api/trips/${seg(a.tripId)}/notes/${a.type}/generate`, params: { id: a.tripId, type: a.type } }),
  }),
];

// ── 執行 ─────────────────────────────────────────────────────────────────────
type ToolResult = { isError?: boolean; content: Array<{ type: 'text'; text: string }>; structuredContent?: Record<string, unknown> };

const toolError = (text: string): ToolResult => ({ isError: true, content: [{ type: 'text', text }] });

async function errorFrom(res: Response): Promise<ToolResult> {
  let code = 'SYS_INTERNAL';
  let message = '';
  try {
    const body = (await res.json()) as { error?: { code?: string; message?: string; detail?: string } | string };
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
  const res = await callHandler(tool.handler, caller, tool.call(args));
  if (!res.ok) return errorFrom(res);
  const raw: unknown = res.status === 204 ? {} : await res.json();
  const data = presentToolOutput(tool.name, caller, raw);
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
    const readOnly = tool.scope === 'trips:read';
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.input,
        annotations: { readOnlyHint: readOnly, destructiveHint: readOnly ? undefined : false, openWorldHint: false },
      },
      (args: Record<string, unknown>) => runTool(tool, caller, args),
    );
  }
  return server;
}
