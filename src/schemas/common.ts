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
    resumeAt: z.string().describe('恢復時間（ISO 8601，UTC）：下個計費月份開始，即太平洋時間每月 1 日 00:00'),
    resumeDate: z.string().describe('恢復日期（台灣日期，YYYY-MM-DD）'),
  }),
}).openapi('MapsQuotaExhaustedError');

export const MapsUnavailableError = z.union([MapsQuotaExhaustedError, ApiError]).openapi('MapsUnavailableError');
