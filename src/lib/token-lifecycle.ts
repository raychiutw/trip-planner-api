/** One owner for grant validation, consumption and complete token issuance.
 * HTTP parsing/serialization and optional OIDC signing stay at the protocol entry.
 */
import { D1Adapter, type AdapterPayload } from './oauth-d1-adapter';
import { generateOpaqueToken } from './crypto';
import { recordAuthEvent } from './auth-audit';
import { alertSecurityEvent } from './security-events';
import type { Env } from '../env';
import { MCP_ACCESS_TOKEN_TTL_SEC, MCP_REFRESH_TOKEN_IDLE_SEC } from './mcp-oauth-token';
import { matchesResource } from './oauth-server/validate-authorize-request';

/** 使用者授權（web／行動端）的 access token：15 分鐘（T9）。外洩的窗口短，靠 refresh 輪替續期。 */
export const USER_ACCESS_TOKEN_TTL_SEC = 15 * 60;
/** service（client_credentials）的 access token：1 小時，長時間的自動化流程不必每 15 分鐘重發。 */
export const SERVICE_ACCESS_TOKEN_TTL_SEC = 60 * 60;
/** 使用者授權的 refresh token：30 天（輪替時沿用同一 grantId 重新起算）。 */
export const REFRESH_TOKEN_TTL_SEC = 30 * 24 * 60 * 60;

/**
 * 排到回應之後才做的工作（waitUntil）。只給「成功路徑的稽核」用：稽核寫入本來就是 best-effort（recordAuthEvent 不丟例外、
 * 失敗只 console.error），改成回應後執行不改變失敗語意；重放／撤銷等安全事件的稽核仍然在回應前完成。
 */
export type Defer = (work: () => Promise<unknown>) => void;

type LifecycleError = 'invalid_request' | 'invalid_grant' | 'invalid_scope' | 'invalid_target';

export type TokenLifecycleResult =
  | {
    ok: true; tokens: { access_token: string; refresh_token: string }; userId: string; scopes: string[]; expiresIn: number;
    /** 核發的 token 是否綁了 DPoP 金鑰（決定回應的 token_type：DPoP／Bearer）。 */
    dpopBound: boolean;
  }
  | { ok: false; error: LifecycleError; description: string };

function failure(error: LifecycleError, description: string): TokenLifecycleResult {
  return { ok: false, error, description };
}

interface AuthorizationCodePayload extends AdapterPayload {
  client_id: string;
  user_id: string;
  /** 第一方直接登入換的 code 沒有 redirect_uri（null）；跳轉授權的 code 有。 */
  redirect_uri: string | null;
  scopes: string[];
  code_challenge: string | null;
  code_challenge_method: 'S256' | null;
  /** Set to grantId of the issued tokens after consume — enables RFC 6749 §10.5 cascade revoke on replay */
  grantId?: string;
  /** 授權請求時綁定的 DPoP 金鑰指紋（選填）。 */
  dpop_jkt?: string;
  /** MCP OAuth：綁定的 resource（token 的 audience）與行程範圍，見 mcp-oauth-token.ts。 */
  aud?: string;
  trip_range?: unknown;
}

/**
 * MCP OAuth 的 grant（帶 aud）沿用到新 token 的欄位與效期；一般 grant 照舊。
 * MCP grant 不綁 DPoP（`dpop: false`）：`/mcp` 只收 Bearer（resolveMcpOAuthToken 拒絕帶 `cnf` 的 token），
 * client 換 code／refresh 時即使帶了 DPoP proof 也核發 Bearer（RFC 9449 §5：token_type 告訴 client 實際的型別）。
 */
function grantShape(row: { aud?: unknown; trip_range?: unknown }): { extra: AdapterPayload; accessTtl: number; refreshTtl: number; dpop: boolean } {
  if (typeof row.aud === 'string') {
    return { extra: { aud: row.aud, trip_range: row.trip_range }, accessTtl: MCP_ACCESS_TOKEN_TTL_SEC, refreshTtl: MCP_REFRESH_TOKEN_IDLE_SEC, dpop: false };
  }
  return { extra: {}, accessTtl: USER_ACCESS_TOKEN_TTL_SEC, refreshTtl: REFRESH_TOKEN_TTL_SEC, dpop: true };
}

/** token 請求帶的 scope。MCP grant 一律發 refresh token，`offline_access`（官方 SDK 會自動帶）不算範圍，略過。 */
function requestedScopesFor(raw: string | undefined, grant: { aud?: unknown }): string[] {
  const scopes = (raw ?? '').split(/\s+/).filter(Boolean);
  return typeof grant.aud === 'string' ? scopes.filter((s) => s !== 'offline_access') : scopes;
}

/**
 * RFC 8707：token 請求的 `resource` 必須與 grant 綁定的一致。MCP grant 換 code 時必帶（MCP 規範 MUST）；
 * refresh 可省略（沿用 grant 的 audience）。一般 grant（預先註冊的 client）帶了一律忽略：不擋既有 client，
 * 核發的 token 也照樣不帶 audience（grantShape 只看 grant 本身的 aud），不會因此拿到 /mcp 的 token。
 */
function resourceMismatch(grantAud: unknown, requested: string | undefined, required: boolean): boolean {
  if (typeof grantAud !== 'string') return false;
  if (!requested) return required;
  return !matchesResource(requested, grantAud);
}

/** Compute SHA-256 hash of code_verifier and base64url encode (per RFC 7636 §4.6). */
async function pkceTransform(verifier: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const bytes = new Uint8Array(buf);
  let str = '';
  for (let i = 0; i < bytes.length; i++) str += String.fromCharCode(bytes[i]!);
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Issue access+refresh tokens. When the source carries a grantId (rotation),
 * the new pair inherits it so revokeByGrantId can cascade across the entire
 * token family — necessary for RFC 6749 §10.5 / OAuth 2.1 §6.1 reuse detection.
 */
async function issueTokenPair(
  db: Env['DB'],
  clientId: string,
  userId: string,
  scopes: string[],
  source: { model: 'AuthorizationCode' | 'RefreshToken'; id: string; grantId?: string },
  dpopJkt: string | undefined,
  shape: ReturnType<typeof grantShape>,
): Promise<{ access_token: string; refresh_token: string; grantId: string } | null> {
  const jkt = shape.dpop ? dpopJkt : undefined;
  const grantId = source.grantId ?? crypto.randomUUID();
  // 48 bytes (~64 char base64url) — RFC 6749 doesn't fix length but 32 bytes
  // ~256 bits of entropy is the de-facto minimum; bump to 48 for headroom.
  const accessToken = generateOpaqueToken(48);
  const refreshToken = generateOpaqueToken(48);

  const stored = await new D1Adapter(db, source.model).storeIssuedPair(
    source.id,
    { client_id: clientId, user_id: userId, scopes, grantId, ...shape.extra, ...(jkt ? { cnf: { jkt } } : {}) },
    { id: accessToken, expiresIn: shape.accessTtl },
    { id: refreshToken, expiresIn: shape.refreshTtl },
  );
  if (!stored) return null;

  return { access_token: accessToken, refresh_token: refreshToken, grantId };
}

export async function exchangeAuthorizationCode(
  env: Env, request: Request, clientId: string,
  body: { code?: string; redirect_uri?: string; code_verifier?: string; scope?: string; resource?: string },
  /** public client 一律強制 PKCE（OAuth 2.1）；confidential 沿用「code 有 challenge 才驗」。 */
  opts: { requirePkce: boolean; dpopJkt?: string; defer?: Defer } = { requirePkce: true },
): Promise<TokenLifecycleResult> {
  const code = body.code;
  if (!code) return failure('invalid_request', 'Missing code');

  const codeAdapter = new D1Adapter(env.DB, 'AuthorizationCode');
  const codeRow = (await codeAdapter.find(code)) as AuthorizationCodePayload | undefined;

  if (!codeRow) {
    return failure('invalid_grant', 'Authorization code expired or invalid');
  }
  // v2.33.97 security: client_id 不對 → reject 不 cascade。否則 leaked auth code
  // 被任意 registered client B 提交即觸發 victim grantId family revoke (DoS)。
  if (codeRow.client_id !== clientId) {
    return failure('invalid_grant', 'code does not belong to this client');
  }
  // null／空字串都表示「沒有 redirect_uri」；兩邊必須一致（第一方 code 不可被帶著 redirect_uri 兌換）
  if ((codeRow.redirect_uri || null) !== (body.redirect_uri || null)) {
    return failure('invalid_grant', 'redirect_uri mismatch');
  }

  if (resourceMismatch(codeRow.aud, body.resource, true)) {
    return failure('invalid_target', 'resource does not match the authorization request');
  }

  // 授權時已綁定金鑰（dpop_jkt）：兌換必須由同一把金鑰簽 proof
  if (typeof codeRow.dpop_jkt === 'string' && codeRow.dpop_jkt !== opts.dpopJkt) {
    return failure('invalid_grant', 'DPoP key does not match the authorization request');
  }
  if (opts.requirePkce && !codeRow.code_challenge) {
    return failure('invalid_grant', 'PKCE required');
  }
  // PKCE verify (if code_challenge was present at authorize)
  if (codeRow.code_challenge) {
    if (!body.code_verifier) {
      return failure('invalid_grant', 'code_verifier required (PKCE)');
    }
    const expectedChallenge = await pkceTransform(body.code_verifier);
    if (expectedChallenge !== codeRow.code_challenge) {
      return failure('invalid_grant', 'code_verifier does not match code_challenge');
    }
  }

  const requestedScopes = requestedScopesFor(body.scope, codeRow);
  if (requestedScopes.some((scope) => !codeRow.scopes.includes(scope))) {
    return failure('invalid_scope', 'Cannot widen scope');
  }
  // Authorization-code scopes remain fixed at consent; refresh supports downscoping.
  const finalScopes = codeRow.scopes;

  if (codeRow.consumed) {
    // Replay attack — RFC 6749 §10.5: cascade-revoke all tokens issued from this grant
    if (codeRow.grantId) {
      await new D1Adapter(env.DB, 'AccessToken').revokeByGrantId(codeRow.grantId);
    }
    await recordAuthEvent(env.DB, request, {
      eventType: 'token_issue',
      outcome: 'failure',
      userId: codeRow.user_id,
      clientId,
      failureReason: 'auth_code_replay',
      metadata: { grantId: codeRow.grantId ?? null, scopes: codeRow.scopes },
    }, env);
    await alertSecurityEvent(env, request, { kind: 'token_replay', reason: 'auth_code_replay', clientId });
    return failure('invalid_grant', 'Authorization code already used (replay detected — tokens revoked)');
  }

  // v2.33.58 round 12 C4: atomic CAS consume BEFORE issueTokenPair。
  // 之前 unconditional UPDATE，平行 2 個 POST /token 都過 consumed 檢查、都 issue、
  // 都 consume，產生 2 個獨立 grantId。改 conditional UPDATE 後輸的 caller 收到 false
  // 就 abort，避免 double-spend。
  const won = await codeAdapter.consume(code);
  if (!won) {
    // Race lost — 另一個 caller 平行 exchange 同 code，treat 同 replay
    await recordAuthEvent(env.DB, request, {
      eventType: 'token_issue',
      outcome: 'failure',
      userId: codeRow.user_id,
      clientId,
      failureReason: 'auth_code_concurrent_exchange',
      metadata: { scopes: codeRow.scopes },
    }, env);
    await alertSecurityEvent(env, request, { kind: 'token_replay', reason: 'auth_code_concurrent_exchange', clientId });
    return failure('invalid_grant', 'Authorization code concurrent exchange detected');
  }
  // Won the race — issue tokens + bind grantId for replay-revoke。
  const shape = grantShape(codeRow);
  const tokens = await issueTokenPair(env.DB, clientId, codeRow.user_id, finalScopes,
    { model: 'AuthorizationCode', id: code }, opts.dpopJkt, shape);
  if (!tokens) return failure('invalid_grant', 'Authorization code no longer available');
  const successAudit = () => recordAuthEvent(env.DB, request, {
    eventType: 'token_issue', outcome: 'success', userId: codeRow.user_id, clientId,
    metadata: { grant_type: 'authorization_code', scopes: finalScopes },
  }, env);
  if (opts.defer) opts.defer(successAudit); else await successAudit();
  return { ok: true, tokens, userId: codeRow.user_id, scopes: finalScopes, expiresIn: shape.accessTtl, dpopBound: shape.dpop && !!opts.dpopJkt };
}

interface RefreshTokenPayload extends AdapterPayload {
  cnf?: { jkt?: string };
  client_id: string;
  user_id: string;
  scopes: string[];
  grantId: string;
  /** Set on rotation (consume) — re-use attempts after this is set trigger family revoke */
  consumed?: number;
  aud?: string;
  trip_range?: unknown;
}

export async function rotateRefreshToken(
  env: Env, request: Request, clientId: string,
  body: { refresh_token?: string; scope?: string; resource?: string },
  opts: { dpopJkt?: string; defer?: Defer; refreshRow?: AdapterPayload } = {},
): Promise<TokenLifecycleResult> {
  const refreshTokenInput = body.refresh_token;
  if (!refreshTokenInput) {
    return failure('invalid_request', 'Missing refresh_token');
  }

  const refreshAdapter = new D1Adapter(env.DB, 'RefreshToken');
  // 呼叫端可能已經把 refresh row 跟 DPoP jti 登記併成同一次往返讀好了（'refreshRow' in opts 才算有給，undefined = 查無）
  const refreshRow = ('refreshRow' in opts ? opts.refreshRow : await refreshAdapter.find(refreshTokenInput)) as RefreshTokenPayload | undefined;

  if (!refreshRow) {
    return failure('invalid_grant', 'refresh_token expired or invalid');
  }

  // v2.33.97 security: client_id 不對 → reject 不 cascade。否則 leaked-once
  // refresh_token 被任意 registered client B 提交即觸發 victim grantId family
  // revoke = permanent DoS handle on victim。先驗 client_id 再驗 consumed。
  if (refreshRow.client_id !== clientId) {
    return failure('invalid_grant', 'refresh_token does not belong to this client');
  }

  // 綁定的 refresh token 必須由同一把金鑰簽 proof（不可降級成 Bearer、也不連坐撤銷：原持有者不受影響）
  const boundJkt = (refreshRow.cnf as { jkt?: unknown } | undefined)?.jkt;
  if (typeof boundJkt === 'string' && boundJkt !== opts.dpopJkt) {
    return failure('invalid_grant', 'DPoP proof required for this refresh_token');
  }

  if (resourceMismatch(refreshRow.aud, body.resource, false)) {
    return failure('invalid_target', 'resource does not match the grant');
  }

  // Optional scope downgrade: caller can request narrower scope
  const requestedScopes = requestedScopesFor(body.scope, refreshRow);
  let finalScopes = refreshRow.scopes;
  if (requestedScopes.length > 0) {
    const invalid = requestedScopes.filter((s) => !refreshRow.scopes.includes(s));
    if (invalid.length > 0) {
      return failure('invalid_scope', `Cannot widen scope: ${invalid.join(', ')}`);
    }
    finalScopes = requestedScopes;
  }

  // Reuse detection (RFC 6749 §10.4 / OAuth 2.1 §6.1): if this row was already
  // consumed by a prior rotation, the refresh token has been replayed →
  // attacker likely has a stolen token. Cascade-revoke the entire family.
  if (refreshRow.consumed) {
    await new D1Adapter(env.DB, 'AccessToken').revokeByGrantId(refreshRow.grantId);
    await recordAuthEvent(env.DB, request, {
      eventType: 'token_revoke',
      outcome: 'failure',
      userId: refreshRow.user_id,
      clientId,
      failureReason: 'refresh_token_reuse',
      metadata: { grantId: refreshRow.grantId },
    }, env);
    await alertSecurityEvent(env, request, { kind: 'token_replay', reason: 'refresh_token_reuse', clientId });
    return failure('invalid_grant', 'refresh_token reuse detected — token family revoked');
  }

  // v2.33.58 round 12 C4: 改 atomic CAS consume — 之前先 issue 再 consume，平行
  // POST /token 兩個都過 .consumed 檢查、都 issue、都 consume，refresh family
  // 分裂。現在先 atomic consume(returns boolean)，輸的 caller 收到 false 就 abort
  // + revoke family (race lost = 雙重 rotation 試圖)。
  const won = await refreshAdapter.consume(refreshTokenInput);
  if (!won) {
    // Race lost — 另一個 caller 同時 rotation 已贏走，cascade revoke 保護
    await new D1Adapter(env.DB, 'AccessToken').revokeByGrantId(refreshRow.grantId);
    await recordAuthEvent(env.DB, request, {
      eventType: 'token_revoke',
      outcome: 'failure',
      userId: refreshRow.user_id,
      clientId,
      failureReason: 'refresh_token_concurrent_rotation',
      metadata: { grantId: refreshRow.grantId },
    }, env);
    await alertSecurityEvent(env, request, { kind: 'token_replay', reason: 'refresh_token_concurrent_rotation', clientId });
    return failure('invalid_grant', 'refresh_token concurrent rotation detected — token family revoked');
  }
  const shape = grantShape(refreshRow);
  const tokens = await issueTokenPair(
    env.DB,
    clientId,
    refreshRow.user_id,
    finalScopes,
    { model: 'RefreshToken', id: refreshTokenInput, grantId: refreshRow.grantId },
    opts.dpopJkt,
    shape,
  );
  if (!tokens) return failure('invalid_grant', 'refresh_token no longer available');
  const successAudit = () => recordAuthEvent(env.DB, request, {
    eventType: 'token_issue',
    outcome: 'success',
    userId: refreshRow.user_id,
    clientId,
    metadata: { grant_type: 'refresh_token', scopes: finalScopes },
  }, env);
  if (opts.defer) opts.defer(successAudit); else await successAudit();
  return { ok: true, tokens, userId: refreshRow.user_id, scopes: finalScopes, expiresIn: shape.accessTtl, dpopBound: shape.dpop && !!opts.dpopJkt };
}
