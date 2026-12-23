import type { ExpenseError, RepaymentError } from './split-core';

export const EXPENSE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const EXPENSE_CATEGORIES = ['food', 'transport', 'lodging', 'ticket', 'shopping', 'other'] as const;

export const MEMBER_NAME_MAX = 50;
export const TITLE_MAX = 100;
export const NOTE_MAX = 2000;
export const DEFAULT_MEMBER_NAME = '旅伴';

const SPLIT_CORE_EXPENSE_ERRORS: readonly ExpenseError[] = [
  'CURRENCY_NOT_ALLOWED',
  'AMOUNT_INVALID',
  'PAYER_UNKNOWN',
  'SPLIT_METHOD_INVALID',
  'SPLIT_EMPTY',
  'SPLIT_MEMBER_UNKNOWN',
  'SPLIT_MEMBER_DUPLICATE',
  'SPLIT_VALUE_INVALID',
  'SPLIT_SUM_MISMATCH',
];

const SPLIT_CORE_REPAYMENT_ONLY_ERRORS: readonly RepaymentError[] = ['MEMBER_UNKNOWN', 'SAME_MEMBER'];

export const EXPENSE_INVALID_REASONS = [...SPLIT_CORE_EXPENSE_ERRORS, ...SPLIT_CORE_REPAYMENT_ONLY_ERRORS, 'USER_NOT_TRIP_MEMBER'] as const;
export type ExpenseInvalidReason = (typeof EXPENSE_INVALID_REASONS)[number];
