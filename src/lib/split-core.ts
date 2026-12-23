export interface Currency {
  code: string;
  decimals: number;
  countries: string[];
}

const MAX_AMOUNT = 999999999999999;

export function toMinorUnits(input: string, currency: Currency): number | null {
  const pattern = currency.decimals === 0 ? /^(0|[1-9]\d*)$/ : new RegExp(`^(0|[1-9]\\d*)(?:\\.(\\d{1,${currency.decimals}}))?$`);
  const m = pattern.exec(input);
  if (!m) return null;
  const minor = BigInt(m[1]! + (m[2] ?? '').padEnd(currency.decimals, '0'));
  return minor > BigInt(MAX_AMOUNT) ? null : Number(minor);
}

export function formatMinorUnits(amount: number, currency: Currency): string {
  if (currency.decimals === 0) return String(amount);
  const digits = String(Math.abs(amount)).padStart(currency.decimals + 1, '0');
  const cut = digits.length - currency.decimals;
  return `${amount < 0 ? '-' : ''}${digits.slice(0, cut)}.${digits.slice(cut)}`;
}

export type SplitMethod = 'equal' | 'exact' | 'percent' | 'shares';

export interface Split {
  memberId: string;
  value?: number;
}

export interface Expense {
  id: string;
  currency: string;
  amount: number;
  payerId: string;
  splitMethod: SplitMethod;
  splits: Split[];
}

export interface Share {
  memberId: string;
  amount: number;
}

function utf8(text: string): number[] {
  const bytes: number[] = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp < 0x80) bytes.push(cp);
    else if (cp < 0x800) bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  }
  return bytes;
}

function fnv1a32(text: string): number {
  let h = 0x811c9dc5;
  for (const byte of utf8(text)) {
    h = Math.imul(h ^ byte, 0x01000193) >>> 0;
  }
  return h;
}

function byMemberId(a: Split, b: Split): number {
  return a.memberId < b.memberId ? -1 : a.memberId > b.memberId ? 1 : 0;
}

export function apportion(expense: Expense): Share[] {
  const splits = [...expense.splits].sort(byMemberId);
  if (expense.splitMethod === 'exact') {
    return splits.map((s) => ({ memberId: s.memberId, amount: s.value ?? 0 }));
  }
  const weights = splits.map((s) => BigInt(expense.splitMethod === 'equal' ? 1 : s.value ?? 0));
  const total = weights.reduce((sum, w) => sum + w, 0n);
  const amount = BigInt(expense.amount);
  const n = splits.length;
  const start = fnv1a32(expense.id) % n;
  const parts = weights.map((w, i) => ({ floor: (amount * w) / total, rest: (amount * w) % total, turn: (i - start + n) % n }));
  let left = amount - parts.reduce((sum, p) => sum + p.floor, 0n);
  const order = parts
    .map((p, i) => ({ ...p, i }))
    .sort((a, b) => (a.rest === b.rest ? a.turn - b.turn : a.rest > b.rest ? -1 : 1));
  for (const p of order) {
    if (left === 0n) break;
    parts[p.i]!.floor += 1n;
    left -= 1n;
  }
  return splits.map((s, i) => ({ memberId: s.memberId, amount: Number(parts[i]!.floor) }));
}

export interface Repayment {
  id: string;
  currency: string;
  amount: number;
  fromId: string;
  toId: string;
}

export interface ValidationContext {
  memberIds: string[];
  allowedCurrencies: string[];
}

export type ExpenseError =
  | 'CURRENCY_NOT_ALLOWED'
  | 'AMOUNT_INVALID'
  | 'PAYER_UNKNOWN'
  | 'SPLIT_METHOD_INVALID'
  | 'SPLIT_EMPTY'
  | 'SPLIT_MEMBER_UNKNOWN'
  | 'SPLIT_MEMBER_DUPLICATE'
  | 'SPLIT_VALUE_INVALID'
  | 'SPLIT_SUM_MISMATCH';

export type RepaymentError = 'CURRENCY_NOT_ALLOWED' | 'AMOUNT_INVALID' | 'MEMBER_UNKNOWN' | 'SAME_MEMBER';

const SPLIT_METHODS: readonly string[] = ['equal', 'exact', 'percent', 'shares'];

function isAmount(value: unknown): boolean {
  return Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= MAX_AMOUNT;
}

function isIntIn(value: unknown, min: number, max: number): boolean {
  return Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max;
}

export function validateExpense(expense: Expense, context: ValidationContext): ExpenseError | null {
  if (!context.allowedCurrencies.includes(expense.currency)) return 'CURRENCY_NOT_ALLOWED';
  if (!isAmount(expense.amount)) return 'AMOUNT_INVALID';
  if (!context.memberIds.includes(expense.payerId)) return 'PAYER_UNKNOWN';
  if (!SPLIT_METHODS.includes(expense.splitMethod)) return 'SPLIT_METHOD_INVALID';
  const splits = expense.splits;
  if (splits.length === 0) return 'SPLIT_EMPTY';
  if (splits.some((s) => !context.memberIds.includes(s.memberId))) return 'SPLIT_MEMBER_UNKNOWN';
  if (new Set(splits.map((s) => s.memberId)).size !== splits.length) return 'SPLIT_MEMBER_DUPLICATE';
  if (expense.splitMethod === 'equal') return null;
  const valid =
    expense.splitMethod === 'exact' ? (v: unknown) => isIntIn(v, 0, MAX_AMOUNT)
    : expense.splitMethod === 'percent' ? (v: unknown) => isIntIn(v, 0, 10000)
    : (v: unknown) => isIntIn(v, 1, Number.MAX_SAFE_INTEGER);
  if (splits.some((s) => !valid(s.value))) return 'SPLIT_VALUE_INVALID';
  const sum = splits.reduce((total, s) => total + (s.value as number), 0);
  if (expense.splitMethod === 'exact' && sum !== expense.amount) return 'SPLIT_SUM_MISMATCH';
  if (expense.splitMethod === 'percent' && sum !== 10000) return 'SPLIT_SUM_MISMATCH';
  return null;
}

export function validateRepayment(repayment: Repayment, context: ValidationContext): RepaymentError | null {
  if (!context.allowedCurrencies.includes(repayment.currency)) return 'CURRENCY_NOT_ALLOWED';
  if (!isAmount(repayment.amount)) return 'AMOUNT_INVALID';
  if (!context.memberIds.includes(repayment.fromId) || !context.memberIds.includes(repayment.toId)) return 'MEMBER_UNKNOWN';
  if (repayment.fromId === repayment.toId) return 'SAME_MEMBER';
  return null;
}

export function suggestTravelCurrencies(countries: string[], currencies: Currency[], homeCurrency: string | null): string[] {
  const out: string[] = [];
  for (const country of countries) {
    const code = currencies.find((c) => c.countries.includes(country))?.code;
    if (code !== undefined && code !== homeCurrency && !out.includes(code)) out.push(code);
  }
  return out;
}

export interface SettleSettings {
  homeCurrency: string;
  travelCurrencies: string[];
  settlementCurrency: string | null;
  rates: Record<string, string>;
}

export interface SettleInput {
  memberIds: string[];
  expenses: Expense[];
  repayments: Repayment[];
  currencies: Currency[];
  settings: SettleSettings;
}

export interface Balance {
  memberId: string;
  paid: number;
  owed: number;
  sent: number;
  received: number;
  net: number;
}

export interface Transfer {
  fromId: string;
  toId: string;
  amount: number;
}

export interface CurrencySettlement {
  currency: string;
  balances: Balance[];
  transfers: Transfer[];
  settled: boolean;
}

export interface CombinedSettlement {
  currency: string;
  balances: Array<{ memberId: string; net: number }>;
  transfers: Transfer[];
  settled: boolean;
}

export interface Settlement {
  byCurrency: CurrencySettlement[];
  settled: boolean;
  combined: CombinedSettlement | null;
  missingRates: string[];
}

const RATE = /^(0|[1-9]\d{0,11})(?:\.(\d{1,8}))?$/;

function parseRate(rate: string | undefined): bigint | null {
  const m = rate === undefined ? null : RATE.exec(rate);
  if (!m) return null;
  const scaled = BigInt(m[1]! + (m[2] ?? '').padEnd(8, '0'));
  return scaled > 0n ? scaled : null;
}

function simplify(memberIds: string[], nets: number[]): Transfer[] {
  const left = [...nets];
  const transfers: Transfer[] = [];
  for (;;) {
    let creditor = -1;
    let debtor = -1;
    left.forEach((v, i) => {
      if (v > 0 && (creditor < 0 || v > left[creditor]!)) creditor = i;
      if (v < 0 && (debtor < 0 || v < left[debtor]!)) debtor = i;
    });
    if (creditor < 0 || debtor < 0) return transfers;
    const amount = Math.min(left[creditor]!, -left[debtor]!);
    transfers.push({ fromId: memberIds[debtor]!, toId: memberIds[creditor]!, amount });
    left[creditor]! -= amount;
    left[debtor]! += amount;
  }
}

function currencyOrder(used: Set<string>, settings: SettleSettings): string[] {
  const ordered = [...settings.travelCurrencies, settings.homeCurrency].filter((c, i, all) => used.has(c) && all.indexOf(c) === i);
  const rest = [...used].filter((c) => !ordered.includes(c)).sort();
  return [...ordered, ...rest];
}

function floorDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b !== 0n && a < 0n ? q - 1n : q;
}

export function settle(input: SettleInput): Settlement {
  const { memberIds, settings } = input;
  const index = new Map(memberIds.map((id, i) => [id, i]));
  const at = (id: string): number => {
    const i = index.get(id);
    if (i === undefined) throw new Error(`UNKNOWN_MEMBER: ${id}`);
    return i;
  };
  const sheets = new Map<string, Balance[]>();
  const sheet = (code: string): Balance[] => {
    let s = sheets.get(code);
    if (!s) {
      s = memberIds.map((memberId) => ({ memberId, paid: 0, owed: 0, sent: 0, received: 0, net: 0 }));
      sheets.set(code, s);
    }
    return s;
  };
  for (const e of input.expenses) {
    const s = sheet(e.currency);
    s[at(e.payerId)]!.paid += e.amount;
    for (const share of apportion(e)) s[at(share.memberId)]!.owed += share.amount;
  }
  for (const r of input.repayments) {
    const s = sheet(r.currency);
    s[at(r.fromId)]!.sent += r.amount;
    s[at(r.toId)]!.received += r.amount;
  }

  const byCurrency = currencyOrder(new Set(sheets.keys()), settings).map((currency) => {
    const balances = sheets.get(currency)!;
    for (const b of balances) b.net = b.paid - b.owed + b.sent - b.received;
    const transfers = simplify(memberIds, balances.map((b) => b.net));
    return { currency, balances, transfers, settled: transfers.length === 0 };
  });
  const settled = byCurrency.every((c) => c.settled);

  const target = settings.settlementCurrency;
  if (target === null) return { byCurrency, settled, combined: null, missingRates: [] };
  const decimalsOf = (code: string): number => {
    const c = input.currencies.find((x) => x.code === code);
    if (!c) throw new Error(`UNKNOWN_CURRENCY: ${code}`);
    return c.decimals;
  };
  const rates = new Map<string, bigint | null>(
    byCurrency.map((c) => [c.currency, c.currency === target ? 100000000n : parseRate(settings.rates[c.currency])]),
  );
  const missingRates = byCurrency.map((c) => c.currency).filter((code) => rates.get(code) === null);
  if (missingRates.length > 0) return { byCurrency, settled, combined: null, missingRates };

  const DENOMINATOR = 10n ** 10n;
  const targetScale = 10n ** BigInt(decimalsOf(target));
  const exact = memberIds.map(() => 0n);
  for (const c of byCurrency) {
    const factor = rates.get(c.currency)! * targetScale * 10n ** BigInt(2 - decimalsOf(c.currency));
    c.balances.forEach((b, i) => {
      exact[i]! += BigInt(b.net) * factor;
    });
  }
  const floors = exact.map((x) => floorDiv(x, DENOMINATOR));
  let carry = -floors.reduce((sum, f) => sum + f, 0n);
  const order = exact
    .map((x, i) => ({ rest: x - floors[i]! * DENOMINATOR, i }))
    .sort((a, b) => (a.rest === b.rest ? a.i - b.i : a.rest > b.rest ? -1 : 1));
  for (const o of order) {
    if (carry <= 0n) break;
    floors[o.i]! += 1n;
    carry -= 1n;
  }
  const nets = floors.map(Number);
  const transfers = simplify(memberIds, nets);
  return {
    byCurrency,
    settled,
    combined: {
      currency: target,
      balances: memberIds.map((memberId, i) => ({ memberId, net: nets[i]! })),
      transfers,
      settled: transfers.length === 0,
    },
    missingRates: [],
  };
}
