/** reports／admin（維運）路由的 OpenAPI schema（文件與契約測試共用）。 */
import { z } from '@hono/zod-openapi';

export const Reports_Body = z.object({
  tripId: z.string(),
  url: z.string().optional(),
  errorCode: z.string().optional(),
  errorMessage: z.string().optional(),
  userAgent: z.string().optional(),
  context: z.string().optional(),
  website: z.string().optional().describe('蜜罐欄位：有值就假裝成功、不儲存'),
  email_confirm: z.string().optional().describe('蜜罐欄位：同 website'),
}).openapi('Reports_Body');

export const Reports_Ok = z.object({ ok: z.boolean() }).openapi('Reports_Ok');

export const Admin_BackfillStatus = z.object({
  version: z.number().int(),
  pending: z.number().int(),
  completed: z.number().int(),
  total: z.number().int(),
  migration_applied_at: z.string().nullable(),
  last_backfill_run_at: z.string().nullable(),
}).openapi('Admin_BackfillStatus');

export const Admin_CacheCleanup = z.object({ deleted: z.number().int() }).openapi('Admin_CacheCleanup');

export const Admin_MapsLockBody = z.object({ reason: z.string().optional().describe('預設 "manual lock by admin"，存入時截 200 字') });
export const Admin_MapsLock = z.object({ locked: z.boolean(), reason: z.string(), locked_at: z.string() }).openapi('Admin_MapsLock');
export const Admin_MapsUnlock = z.object({ locked: z.boolean(), unlocked_at: z.string(), previous_reason: z.string() }).openapi('Admin_MapsUnlock');
export const Admin_MapsSettings = z.object({
  is_locked: z.boolean(),
  locked_reason: z.string(),
  locked_at: z.string().nullable(),
}).openapi('Admin_MapsSettings');

export const Admin_LimitQuery = z.object({
  limit: z.coerce.number().int().optional().describe('預設 50；due-refresh 上限 200、pending-place-id 上限 500'),
});
export const Admin_PoisPendingPlaceIdQuery = Admin_LimitQuery.extend({
  after_id: z.coerce.number().int().optional().describe('游標：只回 id 大於該值的列（id 升冪）'),
});
export const Admin_PoisDueRefresh = z.object({
  rows: z.array(z.object({
    id: z.number().int(),
    name: z.string(),
    place_id: z.string(),
    last_refreshed_at: z.string().nullable(),
  })),
}).openapi('Admin_PoisDueRefresh');
export const Admin_PoisPendingPlaceId = z.object({
  rows: z.array(z.object({
    id: z.number().int(),
    name: z.string(),
    address: z.string().nullable(),
    lat: z.number().nullable().describe('無座標為 null'),
    lng: z.number().nullable().describe('無座標為 null'),
    place_id: z.null().describe('恆為 null（篩選條件）'),
  })),
}).openapi('Admin_PoisPendingPlaceId');

/** 本月至今各 consumed_api method 的請求數（Google Cloud Monitoring）。 */
export const Admin_MapsUsage = z.object({
  month: z.string().openapi({ example: '2026-12' }).describe('計費月份（太平洋時間）'),
  resumeAt: z.string().describe('下個計費月份開始的時間（ISO 8601，UTC）'),
  methods: z.array(z.object({ method: z.string(), used: z.number(), limit: z.number() })),
}).openapi('Admin_MapsUsage');

export const Admin_QuotaEstimate = z.array(z.object({ method: z.string(), count: z.number() })).openapi('Admin_QuotaEstimate');
