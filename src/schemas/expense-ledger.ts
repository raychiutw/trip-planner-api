import { z } from '@hono/zod-openapi';
import { ApiError } from './common';
import { ExpenseSettings } from './expense-settings';
import { CURRENCIES } from '../lib/currencies';
import { EXPENSE_CATEGORIES, EXPENSE_ID_PATTERN, EXPENSE_INVALID_REASONS, MEMBER_NAME_MAX, NOTE_MAX, TITLE_MAX } from '../lib/expense-ledger-rules';

const Id = z.string().regex(EXPENSE_ID_PATTERN).openapi({ example: '3f0c2a1e-8b4d-4c3a-9e2f-1a2b3c4d5e6f', description: '用戶端產生的 UUID（小寫、含連字號）' });
const CurrencyCode = z.enum(CURRENCIES.map((c) => c.code) as [string, ...string[]]);
const DateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).openapi({ example: '2027-03-01' });
const Category = z.enum(EXPENSE_CATEGORIES as unknown as [string, ...string[]]).openapi({ description: '分類：food 餐飲、transport 交通、lodging 住宿、ticket 門票、shopping 購物、other 其他' });
const SplitMethod = z.enum(['equal', 'exact', 'percent', 'shares']).openapi({ description: 'equal 均分、exact 指定金額、percent 百分比（萬分比）、shares 份數' });

export const ExpenseMember = z.object({
  id: z.string(),
  name: z.string(),
  userId: z.string().nullable().openapi({ description: '對應的帳號 id；只在該帳號目前仍是行程成員時回傳，否則為 null' }),
  defaultIncluded: z.boolean().openapi({ description: '新支出預設包含' }),
  defaultShares: z.number().int().openapi({ description: '預設份數（正整數）' }),
  sortOrder: z.number().int(),
  version: z.number().int().openapi({ description: '樂觀鎖版本。自動帶入、還沒存進資料庫的成員為 0；存進資料庫時為 1，之後每次修改加 1' }),
}).openapi('ExpenseMember');

const Split = z.object({
  memberId: z.string(),
  value: z.number().int().optional().openapi({ description: '均分不帶；指定金額為最小單位整數；百分比為萬分比整數（加總 10000）；份數為正整數' }),
});

const BotSource = z.object({ name: z.string(), credentialId: z.string() }).nullable().openapi({ description: '經由 Bot（委派憑證）寫入時的 Bot 名稱與憑證 id；人工寫入為 null' });

export const Expense = z.object({
  id: z.string(),
  currency: z.string(),
  amount: z.number().int().openapi({ description: '金額，以該幣別的最小單位整數表示' }),
  payerId: z.string(),
  splitMethod: SplitMethod,
  splits: z.array(Split),
  title: z.string().nullable(),
  date: z.string().nullable(),
  category: z.string().nullable(),
  note: z.string().nullable(),
  createdBy: z.string().nullable().openapi({ description: '建立者的帳號 id；帳號刪除後為 null' }),
  updatedBy: z.string().nullable(),
  createdByBot: BotSource,
  updatedByBot: BotSource,
  version: z.number().int().openapi({ description: '樂觀鎖版本；建立時為 1，每次修改加 1' }),
  createdAt: z.string(),
  updatedAt: z.string(),
}).openapi('Expense');

export const Repayment = z.object({
  id: z.string(),
  currency: z.string(),
  amount: z.number().int().openapi({ description: '金額，以該幣別的最小單位整數表示' }),
  fromId: z.string().openapi({ description: '付款（還錢）的分帳成員' }),
  toId: z.string().openapi({ description: '收款的分帳成員' }),
  date: z.string().nullable(),
  note: z.string().nullable(),
  createdBy: z.string().nullable().openapi({ description: '建立者的帳號 id；帳號刪除後為 null' }),
  updatedBy: z.string().nullable(),
  createdByBot: BotSource,
  updatedByBot: BotSource,
  version: z.number().int().openapi({ description: '樂觀鎖版本；建立時為 1，每次修改加 1' }),
  createdAt: z.string(),
  updatedAt: z.string(),
}).openapi('Repayment');

export const ExpenseLedger = z.object({
  tripId: z.string(),
  settings: ExpenseSettings,
  members: z.array(ExpenseMember).openapi({ description: '依 sortOrder 排序；已刪除的不列出' }),
  expenses: z.array(Expense).openapi({ description: '依日期（沒有日期的排最後）、建立時間排序' }),
  repayments: z.array(Repayment).openapi({ description: '依日期、建立時間排序' }),
  myMemberId: z.string().nullable().openapi({ description: '呼叫者對應的分帳成員 id；沒有對應時為 null' }),
  canWrite: z.boolean().openapi({ description: '呼叫者能不能新增、修改、刪除分帳資料' }),
}).openapi('ExpenseLedger');

export const ExpenseMemberCreate = z.object({
  name: z.string().min(1).max(MEMBER_NAME_MAX).openapi({ description: `前後空白會去掉，去掉後 1～${MEMBER_NAME_MAX} 字` }),
  userId: z.string().nullable().optional().openapi({ description: '對應的帳號 id，必須是這趟行程目前的成員，且沒有被其他分帳成員對應' }),
  defaultIncluded: z.boolean().optional().openapi({ description: '預設 true' }),
  defaultShares: z.number().int().min(1).optional().openapi({ description: '預設 1' }),
  sortOrder: z.number().int().optional().openapi({ description: '預設排在目前所有成員之後' }),
}).openapi('ExpenseMemberCreate');

export const ExpenseMemberPatch = ExpenseMemberCreate.partial().extend({
  expectedVersion: z.number().int().min(0).openapi({ description: '必填。目前的 version（自動帶入、還沒存的成員為 0）；不符 → 409 STALE_ENTRY' }),
}).openapi('ExpenseMemberPatch', { description: '只改送出的欄位，至少要有一個。userId 送 null 是取消對應' });

const expenseFields = {
  currency: CurrencyCode.openapi({ description: '必須是分帳設定的本國幣別或旅行幣別' }),
  amount: z.number().int().min(1).openapi({ description: '最小單位整數' }),
  payerId: z.string(),
  splitMethod: SplitMethod,
  splits: z.array(Split).min(1),
  title: z.string().max(TITLE_MAX).nullable().optional(),
  date: DateOnly.nullable().optional(),
  category: Category.nullable().optional(),
  note: z.string().max(NOTE_MAX).nullable().optional(),
};

export const ExpenseCreate = z.object(expenseFields).openapi('ExpenseCreate');

export const ExpensePatch = z.object({
  ...Object.fromEntries(Object.entries(expenseFields).map(([k, v]) => [k, v.optional()])),
  expectedVersion: z.number().int().min(1).openapi({ description: '必填。目前的 version；不符 → 409 STALE_ENTRY' }),
} as Record<string, z.ZodTypeAny>).openapi('ExpensePatch', { description: '只改送出的欄位，至少要有一個；驗證以修改後的整筆為準' });

const repaymentFields = {
  currency: CurrencyCode.openapi({ description: '必須是分帳設定的本國幣別或旅行幣別' }),
  amount: z.number().int().min(1).openapi({ description: '最小單位整數' }),
  fromId: z.string().openapi({ description: '付款（還錢）的分帳成員' }),
  toId: z.string().openapi({ description: '收款的分帳成員；不能和 fromId 相同' }),
  date: DateOnly,
  note: z.string().max(NOTE_MAX).nullable().optional(),
};

export const RepaymentCreate = z.object(repaymentFields).openapi('RepaymentCreate');

export const RepaymentPatch = z.object({
  ...Object.fromEntries(Object.entries(repaymentFields).map(([k, v]) => [k, v.optional()])),
  expectedVersion: z.number().int().min(1).openapi({ description: '必填。目前的 version；不符 → 409 STALE_ENTRY' }),
} as Record<string, z.ZodTypeAny>).openapi('RepaymentPatch', { description: '只改送出的欄位，至少要有一個；驗證以修改後的整筆為準' });

export const ExpenseDeleted = z.object({ id: z.string(), deleted: z.literal(true) }).openapi('ExpenseDeleted');

export const ExpectedVersionQuery = z.object({
  expectedVersion: z.string().regex(/^\d+$/).openapi({ description: '必填。目前的 version；不符 → 409 STALE_ENTRY' }),
});

const errorBase = { message: z.string(), detail: z.string().optional() };

export const ExpenseInvalidError = z.object({
  error: z.object({ code: z.literal('EXPENSE_INVALID'), reason: z.enum(EXPENSE_INVALID_REASONS as unknown as [string, ...string[]]), ...errorBase }),
}).openapi('ExpenseInvalidError', { description: '違反分帳規則；reason 說明原因（分帳核心的驗證錯誤碼，或 USER_NOT_TRIP_MEMBER）' });

export const ExpenseMemberStaleError = z.object({
  error: z.object({ code: z.literal('STALE_ENTRY'), current: ExpenseMember, ...errorBase }),
}).openapi('ExpenseMemberStaleError');

export const ExpenseStaleError = z.object({
  error: z.object({ code: z.literal('STALE_ENTRY'), current: Expense, ...errorBase }),
}).openapi('ExpenseStaleError');

export const RepaymentStaleError = z.object({
  error: z.object({ code: z.literal('STALE_ENTRY'), current: Repayment, ...errorBase }),
}).openapi('RepaymentStaleError');

const ERR: Record<number, string> = {
  400: '驗證失敗：DATA_VALIDATION（JSON 或欄位格式不符、id 不是 UUID、缺 expectedVersion）或 EXPENSE_INVALID（違反分帳規則，見 reason）',
  401: '未帶或無效的 bearer（AUTH_REQUIRED／AUTH_INVALID）',
  403: '不是這趟行程的成員（PERM_DENIED）；寫入時 viewer 或沒有 trips:write（刪除為 trips:delete）的憑證也是 403。已發布行程的非成員同樣讀不到',
  404: '行程不存在，或這個 id 不屬於這趟行程、已被刪除（DATA_NOT_FOUND）',
};

const base = (code: number) => ({ description: ERR[code]!, schema: ApiError });

export function ledgerResponses(ok: Record<number, { description: string; schema: z.ZodTypeAny }>, errors: Record<number, { description: string; schema: z.ZodTypeAny } | true>) {
  return {
    ...ok,
    ...Object.fromEntries(Object.entries(errors).map(([c, v]) => [c, v === true ? base(Number(c)) : v])),
  };
}

export const invalidResponse = { description: ERR[400]!, schema: z.union([ExpenseInvalidError, ApiError]) };
export const memberConflictResponse = {
  description: '版本衝突（STALE_ENTRY，error.current 為目前那筆）；成員已被支出或還款引用不能刪除（EXPENSE_MEMBER_IN_USE）；帳號已被其他分帳成員對應（EXPENSE_MEMBER_USER_TAKEN）',
  schema: z.union([ExpenseMemberStaleError, ApiError]),
};
export const expenseConflictResponse = {
  description: '版本衝突（STALE_ENTRY），error.current 為目前那筆',
  schema: ExpenseStaleError,
};
export const repaymentConflictResponse = {
  description: '版本衝突（STALE_ENTRY），error.current 為目前那筆',
  schema: RepaymentStaleError,
};
