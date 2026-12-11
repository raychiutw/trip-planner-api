/**
 * OAuth Server `/authorize` request validator — V2-P4
 *
 * Pure module — caller (functions/api/oauth/authorize.ts，V2-P5 routing fix)
 * 用此驗 incoming authorize request from external OAuth client。
 *
 * Per RFC 6749 §4.1.1（authorization_code grant）：
 *   - response_type=code (only — no implicit/hybrid)
 *   - client_id required，必須在 client_apps + active
 *   - redirect_uri must EXACT match client_apps.redirect_uris (no prefix / wildcard)
 *   - scope subset of client_apps.allowed_scopes
 *   - state recommended (anti-CSRF — 不強制但 warn)
 *   - PKCE required for public clients (code_challenge + code_challenge_method=S256)
 *   - PKCE optional for confidential clients (V2-P6 enforce always)
 */
import { cimdClientAppRow, isCimdClientId, isLoopbackHost, loadCimdClient } from './cimd';

export interface ClientAppRow {
  client_id: string;
  client_type: 'public' | 'confidential';
  app_name: string;
  redirect_uris: string;     // JSON array
  allowed_scopes: string;    // JSON array
  status: 'active' | 'suspended' | 'pending_review';
  /** `cimd`＝CIMD client（client_id 是 metadata document 網址，見 cimd.ts）；沒有＝client_apps 預先註冊。 */
  kind?: 'cimd';
}

export interface AuthorizeRequest {
  response_type?: string;
  client_id?: string;
  redirect_uri?: string;
  scope?: string;
  state?: string;
  code_challenge?: string;
  code_challenge_method?: string;
  prompt?: string;
  /** RFC 8707 的 `resource`（只收一個；出現多個時呼叫端傳 `resourceCount`）。 */
  resource?: string;
  resourceCount?: number;
}

/** 驗證時需要的伺服器端脈絡。 */
export interface AuthorizeContext {
  /** 公開 MCP 的 canonical resource（mcpResourceUrl()）；CIMD client 的 `resource` 必須等於它。 */
  mcpResource?: string;
}

export interface ValidationError {
  code: string;
  message: string;
  /** RFC 6749 spec：error 應 redirect 回 client redirect_uri (除非 redirect_uri 本身 invalid) */
  redirectableToClient: boolean;
}

export interface ValidatedRequest {
  client: ClientAppRow;
  redirectUri: string;
  scopes: string[];
  state: string | null;
  codeChallenge: string | null;
  codeChallengeMethod: 'S256' | null;
  prompt: string | null;
  /** 綁定的 resource（token 的 audience）；只有 CIMD client 會有，等於公開 MCP 的 canonical resource。 */
  resource: string | null;
  /** client 原本申請的範圍（CIMD client 核發的範圍可能較窄，見 MCP_GRANTED_SCOPES）。 */
  requestedScopes: string[];
}

/**
 * CIMD client 實際核發的存取範圍（#113：沿用現有同意頁，一律只給 `trips:read`；
 * 勾選範圍的同意頁在 raychiutw/trip-planner#1775）。
 */
export const MCP_GRANTED_SCOPES: readonly string[] = ['trips:read'];

/** 回呼網址比對：預先註冊的 client 精確比對；CIMD client 的 loopback（localhost／127.0.0.1／[::1]）忽略 port（RFC 8252 §7.3、OAuth 2.1 §8.4.2）。 */
function redirectUriAllowed(registered: string[], requested: string, loopbackAnyPort: boolean): boolean {
  if (registered.includes(requested)) return true;
  if (!loopbackAnyPort) return false;
  let req: URL;
  try {
    req = new URL(requested);
  } catch {
    return false;
  }
  if (req.protocol !== 'http:' || !isLoopbackHost(req.hostname) || req.hash || req.username || req.password) return false;
  return registered.some((r) => {
    try {
      const reg = new URL(r);
      return reg.protocol === 'http:' && reg.hostname === req.hostname && reg.pathname === req.pathname && reg.search === req.search;
    } catch {
      return false;
    }
  });
}

/** `resource` 是否就是公開 MCP 的 canonical resource（scheme／host 不分大小寫；不得有 query、fragment）。 */
export function matchesResource(raw: string, expected: string): boolean {
  let a: URL;
  let b: URL;
  try {
    a = new URL(raw);
    b = new URL(expected);
  } catch {
    return false;
  }
  if (a.hash || raw.includes('#') || a.search || a.username || a.password) return false;
  const norm = (u: URL) => `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`;
  return norm(a) === norm(b);
}

function safeParseArray(json: string): string[] {
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * Validate authorize request against client_apps row。
 *
 * @returns ValidatedRequest on success, ValidationError on fail
 */
export function validateAuthorizeRequest(
  req: AuthorizeRequest,
  client: ClientAppRow | null,
  ctx: AuthorizeContext = {},
): ValidatedRequest | ValidationError {
  const isCimd = client?.kind === 'cimd';
  // 1. client_id check (must be in DB)
  if (!req.client_id) {
    return { code: 'invalid_request', message: 'Missing client_id', redirectableToClient: false };
  }
  if (!client) {
    return { code: 'unauthorized_client', message: 'Unknown client_id', redirectableToClient: false };
  }
  if (client.status !== 'active') {
    return {
      code: 'unauthorized_client',
      message: `Client status: ${client.status}（須 active）`,
      redirectableToClient: false,
    };
  }

  // 2. redirect_uri exact match
  if (!req.redirect_uri) {
    return { code: 'invalid_request', message: 'Missing redirect_uri', redirectableToClient: false };
  }
  const allowedRedirects = safeParseArray(client.redirect_uris);
  if (!redirectUriAllowed(allowedRedirects, req.redirect_uri, isCimd)) {
    return {
      code: 'invalid_request',
      message: 'redirect_uri 不在 client whitelist（exact match required）',
      redirectableToClient: false,
    };
  }

  // 3. response_type
  if (req.response_type !== 'code') {
    return {
      code: 'unsupported_response_type',
      message: 'Only response_type=code supported (V2-P4)',
      redirectableToClient: true,
    };
  }

  // 4. scope subset of allowed_scopes
  const allowedScopes = safeParseArray(client.allowed_scopes);
  const requestedScopes = (req.scope ?? '').split(/\s+/).filter(Boolean);
  // CIMD client 沒帶 scope 時用公開 MCP 的基本範圍（RFC 6749 §3.3：AS 可用預設值）
  if (requestedScopes.length === 0 && isCimd) requestedScopes.push(...MCP_GRANTED_SCOPES);
  if (requestedScopes.length === 0) {
    return {
      code: 'invalid_scope',
      message: 'scope must contain at least one value',
      redirectableToClient: true,
    };
  }
  const invalidScopes = requestedScopes.filter((s) => !allowedScopes.includes(s));
  if (invalidScopes.length > 0) {
    return {
      code: 'invalid_scope',
      message: `Scopes not allowed for this client: ${invalidScopes.join(', ')}`,
      redirectableToClient: true,
    };
  }

  // 4b. resource（RFC 8707）：CIMD client 必帶且必須是公開 MCP；預先註冊的 client 不支援（避免拿到 /mcp 的 token）
  if ((req.resourceCount ?? (req.resource ? 1 : 0)) > 1) {
    return { code: 'invalid_target', message: '只接受一個 resource', redirectableToClient: true };
  }
  if (isCimd) {
    if (!req.resource || !ctx.mcpResource || !matchesResource(req.resource, ctx.mcpResource)) {
      return { code: 'invalid_target', message: 'resource 必須是公開 MCP 的網址', redirectableToClient: true };
    }
  } else if (req.resource) {
    return { code: 'invalid_target', message: '此 client 不支援 resource 參數', redirectableToClient: true };
  }

  // 5. PKCE mandatory for all clients (v2.33.59 round 13: OAuth 2.1 baseline)
  // Previously confidential clients could skip PKCE; per OAuth 2.1 §4.1.1 PKCE
  // gives meaningful defense against authorization-code interception even with
  // client_secret (MITM / malicious extension / address-bar snoop)。
  if (!req.code_challenge) {
    return {
      code: 'invalid_request',
      message: 'PKCE code_challenge required (OAuth 2.1 baseline)',
      redirectableToClient: true,
    };
  }
  if (req.code_challenge_method !== 'S256') {
    return {
      code: 'invalid_request',
      message: 'PKCE code_challenge_method must be S256 (plain not supported)',
      redirectableToClient: true,
    };
  }

  // 6. prompt validation (optional)
  const validPrompts = ['none', 'login', 'consent', 'select_account'];
  if (req.prompt && !validPrompts.includes(req.prompt)) {
    return {
      code: 'invalid_request',
      message: `prompt must be one of: ${validPrompts.join(', ')}`,
      redirectableToClient: true,
    };
  }

  return {
    client,
    redirectUri: req.redirect_uri,
    scopes: isCimd ? [...MCP_GRANTED_SCOPES] : requestedScopes,
    state: req.state ?? null,
    codeChallenge: req.code_challenge ?? null,
    codeChallengeMethod: 'S256',
    prompt: req.prompt ?? null,
    resource: isCimd ? ctx.mcpResource! : null,
    requestedScopes,
  };
}

/**
 * 載入 client（authorize、授權請求端點、token、revoke 共用；找不到 → null）。
 * CIMD 啟用（`opts.cimd`）且 client_id 是 CIMD 網址 → 取 metadata document（快取或抓取，見 cimd.ts）；否則查 client_apps。
 */
export async function loadClientApp(
  db: D1Database,
  clientId: string,
  opts: { cimd?: boolean; request?: Request } = {},
): Promise<ClientAppRow | null> {
  if (isCimdClientId(clientId)) {
    if (!opts.cimd) return null;
    const c = await loadCimdClient(db, clientId, { request: opts.request });
    return c ? cimdClientAppRow(c) : null;
  }
  return db
    .prepare('SELECT client_id, client_type, app_name, redirect_uris, allowed_scopes, status FROM client_apps WHERE client_id = ?')
    .bind(clientId)
    .first<ClientAppRow>();
}

/** 授權請求存下來的、驗過的參數（結構型別，避免依賴 auth-request）。 */
export interface StoredAuthorizeParams {
  client_id: string;
  redirect_uri: string;
  scopes: string[];
  state: string | null;
  code_challenge: string | null;
  code_challenge_method: 'S256' | null;
  prompt: string | null;
  resource?: string | null;
  requested_scopes?: string[];
}

/** 以存下的參數重跑一次驗證（結果的 redirectUri 一定是 client 已註冊的）。失敗 → null。 */
export function revalidateStoredRequest(req: StoredAuthorizeParams, client: ClientAppRow | null, ctx: AuthorizeContext = {}): ValidatedRequest | null {
  const result = validateAuthorizeRequest(
    {
      response_type: 'code',
      client_id: req.client_id,
      redirect_uri: req.redirect_uri,
      scope: (req.requested_scopes ?? req.scopes).join(' '),
      resource: req.resource ?? undefined,
      state: req.state ?? undefined,
      code_challenge: req.code_challenge ?? undefined,
      code_challenge_method: req.code_challenge_method ?? undefined,
      prompt: req.prompt ?? undefined,
    },
    client,
    ctx,
  );
  return 'code' in result ? null : result;
}
