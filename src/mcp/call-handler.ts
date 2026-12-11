/**
 * 以委派憑證直接呼叫既有的舊 handler（不經 HTTP、不經 `/api/*` 的 middleware）。
 *
 * 身分已由 `/mcp` 的 mcpAuth 驗過（resolveMcpCredential：撤銷、過期、停權、audience 不符一律拒絕），所以略過 bearerAuth。
 * `/api/*` 上只放在 middleware 的檢查，這裡逐一補上等效處理（新增 handler 呼叫時要重新確認）：
 *
 * - **companion 路徑白名單**（legacyGates）：它只在請求帶 `X-Request-Scope: companion` 時生效。
 *   內部請求一律從零建構、只帶 `content-type`，外部 `/mcp` 請求上的任何 header（含 companion）都不會轉進來；
 *   所以第三方無法借 companion 身分，handler 看到的永遠是一般請求。
 * - **非 JSON body 的 UTF-8 檢查**（legacyGates）：內部 body 一律是 `JSON.stringify` 的 `application/json`，
 *   該檢查本來就跳過 JSON；JSON 欄位的亂碼偵測在各 handler 內，照常生效。
 * - **全域 onError**：handler 丟出的 AppError 在這裡轉成同形狀的錯誤回應；權限拒絕同樣寫 security event。
 *   非預期例外只進 log，對外回 SYS_INTERNAL（不把內部訊息交給第三方）。
 * - **waitUntil**：轉給 `/mcp` 請求的 executionCtx（觸發 agent、寫快取等背景工作不會被丟掉）。
 * - **以 IP 為單位的限流**（例如 poi-search 的 `poi-search:ip:<IP>`、新建行程的 `trip-create:ip:<IP>`、
 *   匯入的 `trip-import:ip:<IP>`）：第三方從共用 IP 來（ADR-0014），
 *   內部請求的 `CF-Connecting-IP` 改帶 `cred:<credentialId>`，讓這類 bucket 變成以憑證為單位。
 */
import { AppError, errorResponse } from '../errors';
import type { AuthData, Env } from '../env';
import type { LegacyContext } from '../legacy';
import { recordSecurityEvent } from '../lib/security-events';

/** 由 /mcp 路由放進 authInfo.extra，factory 與工具用它拿到呼叫者與 bindings。 */
export interface McpCallerContext {
  auth: AuthData;
  env: Env;
  request: Request;
  waitUntil: (p: Promise<unknown>) => void;
}

export type LegacyHandlerFn = (c: LegacyContext) => Response | Promise<Response>;

export interface HandlerCall {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** 實際路徑（已代入 path 參數），例如 `/api/trips/abc/days/1`。 */
  path: string;
  params?: Record<string, string>;
  query?: Record<string, string | number | undefined>;
  body?: unknown;
}

const PERMISSION_CODES: ReadonlySet<string> = new Set(['PERM_DENIED', 'PERM_ADMIN_ONLY', 'PERM_NOT_OWNER']);

/** 委派憑證在內部請求上的「IP」：讓以 IP 為單位的 bucket 改以憑證為單位。 */
export function credentialBucketIp(auth: AuthData): string {
  return `cred:${auth.delegated?.credentialId ?? auth.clientId ?? 'unknown'}`;
}

export async function callHandler(handler: LegacyHandlerFn, caller: McpCallerContext, call: HandlerCall): Promise<Response> {
  const url = new URL(call.path, caller.request.url);
  for (const [k, v] of Object.entries(call.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
  const headers = new Headers({ 'CF-Connecting-IP': credentialBucketIp(caller.auth) });
  let body: string | undefined;
  if (call.body !== undefined) {
    headers.set('content-type', 'application/json');
    body = JSON.stringify(call.body);
  }
  const request = new Request(url, { method: call.method, headers, body });
  try {
    return await handler({
      request,
      env: caller.env,
      params: call.params ?? {},
      data: { auth: caller.auth },
      waitUntil: caller.waitUntil,
      passThroughOnException: () => {},
      functionPath: url.pathname,
    });
  } catch (err) {
    if (err instanceof AppError) {
      if (PERMISSION_CODES.has(err.code)) {
        await recordSecurityEvent(caller.env, caller.request, {
          kind: 'permission_denied', reason: err.code, userId: caller.auth.userId, clientId: caller.auth.clientId ?? null,
        });
      }
      return errorResponse(err);
    }
    console.error('[mcp] handler error', call.method, url.pathname, err);
    return errorResponse(new AppError('SYS_INTERNAL'));
  }
}
