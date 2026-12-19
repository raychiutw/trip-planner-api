import type { OpenAPIHono } from '@hono/zod-openapi';
import type { AppEnv } from '../../env';
import { legacyRoute } from '../../legacy';
import * as S from '../../schemas/expense-settings';
import * as L from '../../schemas/expense-ledger';
import { onRequestGet as currenciesGet } from '../handlers/currencies';
import * as settings from '../handlers/trips/@id/expense-settings';
import * as ledger from '../handlers/trips/@id/ledger';
import * as member from '../handlers/trips/@id/expense-members/@memberId';
import * as expense from '../handlers/trips/@id/expenses/@expenseId';
import * as repayment from '../handlers/trips/@id/repayments/@repaymentId';

export function registerExpenseRoutes(app: OpenAPIHono<AppEnv>): void {
  legacyRoute(app, {
    method: 'get', path: '/api/currencies', auth: 'none', handler: currenciesGet, summary: '分帳：幣別清單',
    docs: { responses: { 200: { description: '支援的幣別（代碼、中文名稱、最小單位、對應國家）；Cache-Control public 1 小時', schema: S.CurrencyList } } },
  });
  legacyRoute(app, {
    method: 'get', path: '/api/trips/:id/expense-settings', auth: 'required', handler: settings.onRequestGet, summary: '分帳設定：讀取',
    docs: { responses: S.responsesOf({ 200: { description: '這趟行程的分帳設定；沒設定過回預設值（version 0）', schema: S.ExpenseSettings } }, 401, 403, 404) },
  });
  legacyRoute(app, {
    method: 'patch', path: '/api/trips/:id/expense-settings', auth: 'required', handler: settings.onRequestPatch, summary: '分帳設定：修改',
    docs: { body: S.ExpenseSettingsPatch, responses: { ...S.responsesOf({ 200: { description: '修改後的分帳設定（version 加 1）', schema: S.ExpenseSettings } }, 400, 401, 403), 409: S.settingsConflictResponse } },
  });
  legacyRoute(app, {
    method: 'get', path: '/api/trips/:id/ledger', auth: 'required', handler: ledger.onRequestGet, summary: '帳本：整本讀取',
    docs: { responses: L.ledgerResponses({ 200: { description: '分帳設定、分帳成員（含自動帶入、尚未存的成員）、支出，以及呼叫者對應的成員與能不能寫', schema: L.ExpenseLedger } }, { 401: true, 403: true, 404: true }) },
  });
  legacyRoute(app, {
    method: 'put', path: '/api/trips/:id/expense-members/:memberId', auth: 'required', handler: member.onRequestPut, summary: '分帳成員：新增（用戶端 UUID）',
    docs: { body: L.ExpenseMemberCreate, responses: L.ledgerResponses({
      201: { description: '新增的分帳成員（version 1）', schema: L.ExpenseMember },
      200: { description: '同 id 已存在於這趟行程（含自動帶入、還沒存的成員）：回目前那筆，不比對內容', schema: L.ExpenseMember },
    }, { 400: L.invalidResponse, 401: true, 403: true, 404: true, 409: L.memberConflictResponse }) },
  });
  legacyRoute(app, {
    method: 'patch', path: '/api/trips/:id/expense-members/:memberId', auth: 'required', handler: member.onRequestPatch, summary: '分帳成員：修改',
    docs: { body: L.ExpenseMemberPatch, responses: L.ledgerResponses({ 200: { description: '修改後的分帳成員；自動帶入的成員這時才存進資料庫', schema: L.ExpenseMember } },
      { 400: L.invalidResponse, 401: true, 403: true, 404: true, 409: L.memberConflictResponse }) },
  });
  legacyRoute(app, {
    method: 'delete', path: '/api/trips/:id/expense-members/:memberId', auth: 'required', handler: member.onRequestDelete, summary: '分帳成員：刪除',
    docs: { query: L.ExpectedVersionQuery, responses: L.ledgerResponses({ 200: { description: '已刪除；自動帶入的成員刪除後不會再被帶入', schema: L.ExpenseDeleted } },
      { 400: true, 401: true, 403: true, 404: true, 409: L.memberConflictResponse }) },
  });
  legacyRoute(app, {
    method: 'put', path: '/api/trips/:id/expenses/:expenseId', auth: 'required', handler: expense.onRequestPut, summary: '支出：新增（用戶端 UUID）',
    docs: { body: L.ExpenseCreate, responses: L.ledgerResponses({
      201: { description: '新增的支出（version 1）；被引用的自動帶入成員這時才存進資料庫', schema: L.Expense },
      200: { description: '同 id 已存在於這趟行程：回目前那筆，不比對內容', schema: L.Expense },
    }, { 400: L.invalidResponse, 401: true, 403: true, 404: true }) },
  });
  legacyRoute(app, {
    method: 'patch', path: '/api/trips/:id/expenses/:expenseId', auth: 'required', handler: expense.onRequestPatch, summary: '支出：修改',
    docs: { body: L.ExpensePatch, responses: L.ledgerResponses({ 200: { description: '修改後的支出', schema: L.Expense } },
      { 400: L.invalidResponse, 401: true, 403: true, 404: true, 409: L.expenseConflictResponse }) },
  });
  legacyRoute(app, {
    method: 'delete', path: '/api/trips/:id/expenses/:expenseId', auth: 'required', handler: expense.onRequestDelete, summary: '支出：刪除',
    docs: { query: L.ExpectedVersionQuery, responses: L.ledgerResponses({ 200: { description: '已刪除', schema: L.ExpenseDeleted } },
      { 400: true, 401: true, 403: true, 404: true, 409: L.expenseConflictResponse }) },
  });
  legacyRoute(app, {
    method: 'put', path: '/api/trips/:id/repayments/:repaymentId', auth: 'required', handler: repayment.onRequestPut, summary: '還款：新增（用戶端 UUID）',
    docs: { body: L.RepaymentCreate, responses: L.ledgerResponses({
      201: { description: '新增的還款（version 1）；被引用的自動帶入成員這時才存進資料庫', schema: L.Repayment },
      200: { description: '同 id 已存在於這趟行程：回目前那筆，不比對內容', schema: L.Repayment },
    }, { 400: L.invalidResponse, 401: true, 403: true, 404: true }) },
  });
  legacyRoute(app, {
    method: 'patch', path: '/api/trips/:id/repayments/:repaymentId', auth: 'required', handler: repayment.onRequestPatch, summary: '還款：修改',
    docs: { body: L.RepaymentPatch, responses: L.ledgerResponses({ 200: { description: '修改後的還款', schema: L.Repayment } },
      { 400: L.invalidResponse, 401: true, 403: true, 404: true, 409: L.repaymentConflictResponse }) },
  });
  legacyRoute(app, {
    method: 'delete', path: '/api/trips/:id/repayments/:repaymentId', auth: 'required', handler: repayment.onRequestDelete, summary: '還款：刪除',
    docs: { query: L.ExpectedVersionQuery, responses: L.ledgerResponses({ 200: { description: '已刪除', schema: L.ExpenseDeleted } },
      { 400: true, 401: true, 403: true, 404: true, 409: L.repaymentConflictResponse }) },
  });
}
