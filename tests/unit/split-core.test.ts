import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as core from '../../src/lib/split-core';
import { CURRENCIES } from '../../src/lib/currencies';

const FIXTURE = path.join(__dirname, '../fixtures/split-core-cases.json');
const SOURCE = path.join(__dirname, '../../src/lib/split-core.ts');
const doc = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
const currencies: core.Currency[] = doc.currencies;
const currencyOf = (code: string) => currencies.find((c) => c.code === code)!;

type Case = Record<string, any> & { name: string; expected: unknown };
const group = (key: string): Case[] => doc[key] ?? [];

describe('分帳核心：共用測試資料', () => {
  it('測試資料的幣別清單與 api 的幣別清單相同', () => {
    expect(currencies).toEqual(CURRENCIES.map(({ code, decimals, countries }) => ({ code, decimals, countries })));
  });

  describe('toMinorUnits', () => {
    for (const c of group('toMinorUnits')) {
      it(c.name, () => expect(core.toMinorUnits(c.input, currencyOf(c.currency))).toBe(c.expected));
    }
  });

  describe('formatMinorUnits', () => {
    for (const c of group('formatMinorUnits')) {
      it(c.name, () => expect(core.formatMinorUnits(c.amount, currencyOf(c.currency))).toBe(c.expected));
    }
  });

  describe('apportion', () => {
    for (const c of group('apportion')) {
      it(c.name, () => expect(core.apportion(c.expense)).toEqual(c.expected));
    }
  });

  describe('validateExpense', () => {
    for (const c of group('validateExpense')) {
      it(c.name, () => expect(core.validateExpense(c.expense, c.context)).toBe(c.expected));
    }
  });

  describe('validateRepayment', () => {
    for (const c of group('validateRepayment')) {
      it(c.name, () => expect(core.validateRepayment(c.repayment, c.context)).toBe(c.expected));
    }
  });

  describe('suggestTravelCurrencies', () => {
    for (const c of group('suggestTravelCurrencies')) {
      it(c.name, () => expect(core.suggestTravelCurrencies(c.countries, currencies, c.homeCurrency)).toEqual(c.expected));
    }
  });

  describe('settle', () => {
    for (const c of group('settle')) {
      it(c.name, () => expect(core.settle({ ...c.input, currencies })).toEqual(c.expected));
    }
  });
});

describe('分帳核心：零依賴', () => {
  it('不 import 任何模組', () => {
    const source = fs.readFileSync(SOURCE, 'utf8');
    expect(source).not.toMatch(/^\s*import\b/m);
    expect(source).not.toMatch(/\bimport\s*\(/);
    expect(source).not.toMatch(/\brequire\s*\(/);
  });

  it('只露出約定的進入點', () => {
    expect(Object.keys(core).sort()).toEqual(
      ['apportion', 'formatMinorUnits', 'settle', 'suggestTravelCurrencies', 'toMinorUnits', 'validateExpense', 'validateRepayment'],
    );
  });
});
