import type { OpenAPIHono } from '@hono/zod-openapi';
import type { AppEnv } from '../../env';
import { legacyRoute } from '../../legacy';
import * as S from '../../schemas/expense-settings';
import { onRequestGet as currenciesGet } from '../handlers/currencies';
import * as settings from '../handlers/trips/@id/expense-settings';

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
    docs: { body: S.ExpenseSettingsPatch, responses: S.responsesOf({ 200: { description: '修改後的分帳設定（version 加 1）', schema: S.ExpenseSettings } }, 400, 401, 403, 409) },
  });
}
