import { AppError } from '../errors';
import { CURRENCIES } from '../lib/currencies';
import { formatMinorUnits, toMinorUnits, type SplitMethod } from '../lib/split-core';

export interface SplitInput {
  memberId: string;
  value?: string;
}

function invalid(message: string): never {
  throw new AppError('DATA_VALIDATION', message);
}

function currencyOf(code: string) {
  const c = CURRENCIES.find((x) => x.code === code);
  if (!c) invalid(`幣別 ${code} 不在幣別清單內`);
  return c;
}

export function formatMoney(amount: number, code: string): string {
  return formatMinorUnits(amount, currencyOf(code));
}

export function parseMoney(input: string, code: string, field: string): number {
  const currency = currencyOf(code);
  const minor = toMinorUnits(input, currency);
  if (minor === null) {
    invalid(`${field} 必須是不帶正負號的十進位字串，${code} 最多 ${currency.decimals} 位小數`);
  }
  return minor;
}

const PERCENT = /^(0|[1-9]\d{0,2})(?:\.(\d{1,2}))?$/;

export function formatPercent(basisPoints: number): string {
  const whole = Math.trunc(basisPoints / 100);
  const frac = String(basisPoints % 100).padStart(2, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : String(whole);
}

export function parsePercent(input: string, field: string): number {
  const m = PERCENT.exec(input);
  if (!m) invalid(`${field} 必須是百分比十進位字串（例如 "33.33"），最多 2 位小數`);
  return Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
}

export function parseShares(input: string, field: string): number {
  if (!/^[1-9]\d{0,8}$/.test(input)) invalid(`${field} 必須是正整數字串（例如 "2"）`);
  return Number(input);
}

export function formatSplitValue(method: SplitMethod, value: number, currency: string): string {
  if (method === 'exact') return formatMoney(value, currency);
  if (method === 'percent') return formatPercent(value);
  return String(value);
}

export function parseSplits(method: SplitMethod, splits: SplitInput[], currency: string | undefined): Array<{ memberId: string; value?: number }> {
  return splits.map((s, i) => {
    const field = `splits[${i}].value`;
    if (method === 'equal') {
      if (s.value !== undefined) invalid(`均分（equal）不帶 ${field}`);
      return { memberId: s.memberId };
    }
    if (s.value === undefined) invalid(`${method} 的分攤必須帶 ${field}`);
    if (method === 'exact') return { memberId: s.memberId, value: parseMoney(s.value, currency!, field) };
    if (method === 'percent') return { memberId: s.memberId, value: parsePercent(s.value, field) };
    return { memberId: s.memberId, value: parseShares(s.value, field) };
  });
}
