/** 全域 middleware：request id、安全標頭、CORS。順序由 createApp 決定（安全標頭最外層，連錯誤與拒絕回應都套得到）。 */
import type { MiddlewareHandler } from 'hono';
import { AppError, errorResponse } from './errors';
import type { AppEnv, Env } from './env';

export const requestId: MiddlewareHandler<AppEnv> = async (c, next) => {
  const id = crypto.randomUUID();
  c.set('requestId', id);
  await next();
  c.header('X-Request-Id', id);
};

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Strict-Transport-Security': 'max-age=63072000; includeSubDomains',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
};

export const securityHeaders: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next();
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) c.header(k, v);
  // 有登入身分的回應一律 private, no-store（handler 不能用 public 蓋掉）；其餘預設 no-store，handler 自訂的照舊。
  // SSE 長連線的快取標頭由串流 handler 自己決定（與 web 的 _middleware 一致），這裡不碰。
  const cacheControl = c.res.headers.get('Cache-Control');
  if (!c.res.headers.get('Content-Type')?.includes('text/event-stream')) {
    if (c.get('auth') != null) {
      if (!cacheControl || !/private|no-store/.test(cacheControl)) c.header('Cache-Control', 'private, no-store');
    } else if (!cacheControl) c.header('Cache-Control', 'no-store');
  }
  c.res.headers.delete('X-Powered-By');
  c.res.headers.delete('Server');
};

function allowedOrigins(env: Env): Set<string> {
  return new Set((env.ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean));
}

const ALLOW_METHODS = 'GET, POST, PUT, PATCH, DELETE, OPTIONS';
const ALLOW_HEADERS = 'Authorization, Content-Type, DPoP, Idempotency-Key, X-Request-Scope';

/**
 * 公開的探索文件（PRM、授權伺服器探索文件、JWKS）：不含任何使用者資料、不收憑證，任何 Origin 都可讀。
 * 瀏覽器端的 MCP client（例如 MCP Inspector）在瀏覽器裡做 OAuth 探索，不開放就讀不到（#112）。
 */
function isPublicMetadataPath(path: string): boolean {
  return path.startsWith('/.well-known/') || path.startsWith('/api/oauth/.well-known/');
}

/**
 * 白名單內才放行；不在白名單（含 `null`、空字串）→ 403，連 preflight 也一樣。
 * 沒有 Origin（mobile、伺服器對伺服器）→ 直接放行。認證走 bearer，不開 credentials。
 */
export const cors: MiddlewareHandler<AppEnv> = async (c, next) => {
  const origin = c.req.header('Origin');
  if (origin === undefined) return next();
  if (isPublicMetadataPath(c.req.path)) {
    // 只開 GET；不設 Allow-Credentials（`*` 本來就不能配憑證）
    if (c.req.method === 'OPTIONS') {
      c.header('Access-Control-Allow-Origin', '*');
      c.header('Access-Control-Allow-Methods', 'GET, OPTIONS');
      c.header('Access-Control-Allow-Headers', '*');
      c.header('Access-Control-Max-Age', '600');
      return c.body(null, 204);
    }
    await next();
    c.header('Access-Control-Allow-Origin', '*');
    return;
  }
  if (!allowedOrigins(c.env).has(origin)) return errorResponse(new AppError('PERM_DENIED'));

  const setCorsHeaders = () => {
    c.header('Access-Control-Allow-Origin', origin);
    c.header('Vary', 'Origin');
    c.header('Access-Control-Expose-Headers', 'Retry-After, X-Request-Id');
  };
  if (c.req.method === 'OPTIONS') {
    setCorsHeaders();
    c.header('Access-Control-Allow-Methods', ALLOW_METHODS);
    c.header('Access-Control-Allow-Headers', ALLOW_HEADERS);
    c.header('Access-Control-Max-Age', '600');
    return c.body(null, 204);
  }
  await next();
  // 在 next() 之後才設：token／login 這類路由直接回傳原始 Response，錯誤也走 onError 另建 Response，
  // 事前用 c.header 設的標頭會被丟掉，瀏覽器就把真正的錯誤顯示成「沒有 Access-Control-Allow-Origin」。
  setCorsHeaders();
};
