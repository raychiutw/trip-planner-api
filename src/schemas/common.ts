/** 各路由組共用的 schema（OpenAPI 文件與契約測試共用）。 */
import { z } from '@hono/zod-openapi';

/** 使用者面向端點的巢狀錯誤（見 src/errors.ts）；5xx 不帶 detail。 */
export const ApiError = z.object({
  error: z.object({
    code: z.string().openapi({ example: 'DATA_NOT_FOUND' }),
    message: z.string(),
    detail: z.string().optional(),
  }),
}).openapi('ApiError');

export const MapsQuotaExhaustedError = z.object({
  error: z.object({
    code: z.literal('MAPS_QUOTA_EXHAUSTED'),
    message: z.string(),
    reason: z.enum(['upstream_rate_limit', 'monthly_limit']).describe('upstream_rate_limit：Google 回額度錯誤，稍後即可再試；monthly_limit：本月額度用完'),
    resumeAt: z.string().describe('恢復時間（ISO 8601，UTC）'),
    resumeDate: z.string().describe('恢復日期（台灣日期，YYYY-MM-DD）'),
    nextFrom: z.string().optional().describe('僅重算交通（recompute-travel）：已寫入到這段之前，之後以 from=<nextFrom> 續算'),
  }),
}).openapi('MapsQuotaExhaustedError');

export const MapsUnavailableError = z.union([MapsQuotaExhaustedError, ApiError]).openapi('MapsUnavailableError');

export const BotSource = z.object({ name: z.string(), credentialId: z.string() }).nullable().openapi({ description: '經由 Bot（委派憑證）寫入時的 Bot 名稱與憑證 id；人工寫入為 null' });
