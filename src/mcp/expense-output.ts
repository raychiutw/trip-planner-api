import { CURRENCIES, type Currency } from '../lib/currencies';
import { settle, type Expense, type Repayment } from '../lib/split-core';
import { formatMoney as money, formatSplitValue } from './expense-input';

interface LedgerSettings {
  homeCurrency: string;
  travelCurrencies: string[];
  settlementCurrency: string | null;
  rates: Record<string, string>;
}

interface LedgerExpense extends Expense {
  [key: string]: unknown;
}

interface LedgerRepayment extends Repayment {
  [key: string]: unknown;
}

interface Ledger {
  settings: LedgerSettings;
  members: Array<{ id: string; name: string }>;
  expenses: LedgerExpense[];
  repayments?: LedgerRepayment[];
  [key: string]: unknown;
}

function currencyOf(code: string): Currency {
  const c = CURRENCIES.find((x) => x.code === code);
  if (!c) throw new Error(`UNKNOWN_CURRENCY: ${code}`);
  return c;
}

function usedCurrencies(ledger: Ledger): Array<{ code: string; name: string; decimals: number }> {
  const { settings } = ledger;
  const codes = [
    ...settings.travelCurrencies,
    settings.homeCurrency,
    ...(settings.settlementCurrency ? [settings.settlementCurrency] : []),
    ...Object.keys(settings.rates),
    ...ledger.expenses.map((e) => e.currency),
    ...(ledger.repayments ?? []).map((r) => r.currency),
  ];
  return [...new Set(codes)].map((code) => {
    const { name, decimals } = currencyOf(code);
    return { code, name, decimals };
  });
}

export function presentExpense(data: unknown): unknown {
  const e = data as LedgerExpense;
  return {
    ...e,
    amount: money(e.amount, e.currency),
    splits: e.splits.map((s) => (s.value === undefined ? s : { ...s, value: formatSplitValue(e.splitMethod, s.value, e.currency) })),
  };
}

export function presentRepayment(data: unknown): unknown {
  const r = data as LedgerRepayment;
  return { ...r, amount: money(r.amount, r.currency) };
}

export function presentLedger(data: unknown): unknown {
  const ledger = data as Ledger;
  return {
    ...ledger,
    currencies: usedCurrencies(ledger),
    expenses: ledger.expenses.map(presentExpense),
    ...(ledger.repayments ? { repayments: ledger.repayments.map(presentRepayment) } : {}),
  };
}

export function presentSettlement(data: unknown): unknown {
  const ledger = data as Ledger;
  const result = settle({
    memberIds: ledger.members.map((m) => m.id),
    expenses: ledger.expenses,
    repayments: ledger.repayments ?? [],
    currencies: [...CURRENCIES],
    settings: ledger.settings,
  });
  const transfers = (list: Array<{ fromId: string; toId: string; amount: number }>, code: string) =>
    list.map((t) => ({ ...t, amount: money(t.amount, code) }));
  return {
    members: ledger.members.map((m) => ({ id: m.id, name: m.name })),
    currencies: usedCurrencies(ledger),
    byCurrency: result.byCurrency.map((c) => ({
      currency: c.currency,
      balances: c.balances.map((b) => ({
        memberId: b.memberId,
        paid: money(b.paid, c.currency),
        owed: money(b.owed, c.currency),
        sent: money(b.sent, c.currency),
        received: money(b.received, c.currency),
        net: money(b.net, c.currency),
      })),
      transfers: transfers(c.transfers, c.currency),
      settled: c.settled,
    })),
    settled: result.settled,
    combined: result.combined && {
      currency: result.combined.currency,
      balances: result.combined.balances.map((b) => ({ memberId: b.memberId, net: money(b.net, result.combined!.currency) })),
      transfers: transfers(result.combined.transfers, result.combined.currency),
      settled: result.combined.settled,
    },
    missingRates: result.missingRates,
  };
}
