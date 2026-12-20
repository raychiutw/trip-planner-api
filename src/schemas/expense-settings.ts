import { z } from '@hono/zod-openapi';
import { ApiError, BotSource } from './common';
import { CURRENCIES, DEFAULT_HOME_CURRENCY, RATE_PATTERN, isValidRate } from '../lib/currencies';

const CurrencyCode = z.enum(CURRENCIES.map((c) => c.code) as [string, ...string[]]).openapi({ description: '幣別代碼，必須在 GET /api/currencies 的清單內' });
const Rate = z.string().regex(RATE_PATTERN).refine(isValidRate, '匯率必須大於 0').openapi({ example: '0.2134', description: '正的十進位字串，最多 8 位小數' });

export const Currency = z.object({
  code: z.string().openapi({ example: 'JPY', description: 'ISO 4217 代碼' }),
  name: z.string().openapi({ example: '日圓' }),
  decimals: z.union([z.literal(0), z.literal(2)]).openapi({ description: '最小單位：0＝整數，2＝小數兩位（依實際付現習慣，不完全照 ISO 4217）' }),
  countries: z.array(z.string()).openapi({ description: '對應的 ISO 3166-1 alpha-2 國家／地區代碼，依此建議旅行幣別' }),
}).openapi('Currency');

export const CurrencyList = z.object({ items: z.array(Currency) }).openapi('CurrencyList');

export const ExpenseSettings = z.object({
  tripId: z.string(),
  homeCurrency: z.string().openapi({ example: DEFAULT_HOME_CURRENCY, description: `本國幣別；沒設定過為 ${DEFAULT_HOME_CURRENCY}` }),
  travelCurrencies: z.array(z.string()).openapi({ example: ['JPY'], description: '旅行幣別，有序；第一個是預設幣別；可以為空' }),
  settlementCurrency: z.string().nullable().openapi({ description: '合併結算用的結算幣別；null＝只做分開結算' }),
  rates: z.record(z.string(), z.string()).openapi({ example: { TWD: '0.2' }, description: '其他幣別 → 結算幣別的匯率（十進位字串）：1 單位該幣別＝多少結算幣別' }),
  version: z.number().int().openapi({ description: '樂觀鎖版本；沒設定過為 0，每次修改加 1' }),
  updatedAt: z.string().nullable(),
  createdByBot: BotSource,
  updatedByBot: BotSource,
}).openapi('ExpenseSettings');

const ERR: Record<number, string> = {
  400: '驗證失敗（DATA_VALIDATION：JSON 無效、幣別不在清單內或重複、匯率格式不符…）',
  401: '未帶或無效的 bearer（AUTH_REQUIRED／AUTH_INVALID）',
  403: '不是這趟行程的成員（PERM_DENIED）；修改時 viewer 也是 403。已發布行程的非成員同樣讀不到',
  404: '行程不存在（DATA_NOT_FOUND）',
  409: '版本衝突（STALE_ENTRY）：expectedVersion 與目前的 version 不符',
};

export function responsesOf(ok: Record<number, { description: string; schema?: z.ZodTypeAny }>, ...errors: number[]) {
  return { ...ok, ...Object.fromEntries(errors.map((c) => [c, { description: ERR[c]!, schema: ApiError }])) };
}

export const ExpenseSettingsPatch = z.object({
  expectedVersion: z.number().int().min(0).openapi({ description: '必填。目前的 version（沒設定過為 0）；不符 → 409 STALE_ENTRY' }),
  homeCurrency: CurrencyCode.optional(),
  travelCurrencies: z.array(CurrencyCode).optional().openapi({ description: '不可重複、不可包含本國幣別' }),
  settlementCurrency: CurrencyCode.nullable().optional().openapi({ description: '必須是本國幣別或旅行幣別之一；null＝不合併結算（此時 rates 必須為空）' }),
  rates: z.partialRecord(CurrencyCode, Rate).optional().openapi({ description: '整份取代。鍵必須是本國幣別或旅行幣別、且不是結算幣別' }),
}).openapi('ExpenseSettingsPatch', { description: '只改送出的欄位，至少要有一個；檢查以修改後的整份設定為準' });

export const ExpenseCurrencyInUseError = z.object({
  error: z.object({
    code: z.literal('EXPENSE_CURRENCY_IN_USE'),
    currencies: z.array(z.string()).openapi({ description: '已有支出或還款使用、因此不能移除的幣別' }),
    message: z.string(),
    detail: z.string().optional(),
  }),
}).openapi('ExpenseCurrencyInUseError');

export const settingsConflictResponse = {
  description: '版本衝突（STALE_ENTRY）：expectedVersion 與目前的 version 不符；或要移除的本國、旅行幣別已有支出或還款使用（EXPENSE_CURRENCY_IN_USE，error.currencies 列出這些幣別）',
  schema: z.union([ExpenseCurrencyInUseError, ApiError]),
};
