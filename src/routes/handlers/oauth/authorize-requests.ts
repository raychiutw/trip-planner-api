/**
 * 授權請求的 JSON 端點（同意畫面由 web 呈現；這裡只提供資料與決定）。
 *
 *   GET  /api/oauth/authorize/requests/:id          → 顯示用資料（client 名稱、scope、是否已同意過）
 *   POST /api/oauth/authorize/requests/:id/approve  → 寫入 Consent、產生 authorization code，回 { redirect_to }
 *   POST /api/oauth/authorize/requests/:id/deny     → 回帶 error=access_denied 與 state 的 { redirect_to }
 *   POST /api/oauth/authorize/requests/:id/intent   → body { intent: 'enable'|null }，記下生物辨識意圖（204）
 *
 * 安全重點：
 * - 一律要 bearer 使用者（service token 沒有使用者身份 → 403）。
 * - AuthRequest 只在 TTL 內有效；approve／deny 先「搶佔刪除」再做事，所以單次使用（重放、平行重送只有一個贏家）。
 * - redirect_to 一律由 server 端存的、已驗過的 redirect_uri 組成；不收任何由 web 傳入的 URL 或參數。
 *   approve 時再驗一次 client（仍啟用、redirect_uri 仍已註冊），避免授權請求建立後 client 被停用或改註冊。
 * - 意圖只綁定設定它的使用者；approve 時只有同一位使用者才會讓 server 在 redirect_to 加 biometric_intent 旗標（值只來自白名單）。
 * - 重新驗證模式已移除（ADR-0019）：prompt=login、expected_account 不影響批准，不要求剛用密碼登入、不比對帳號。
 * - CIMD client（MCP OAuth，#113）：GET 多回 client.kind、redirect_host、localhost_redirect、mcp；approve 發的 code 帶
 *   aud（resource）與 trip_range，換出的 token 只能用在 /mcp（見 mcp-oauth-token.ts）。
 * - MCP OAuth 的勾選（#116）：GET 的 scopes 是預設勾選；approve 可帶 body `{ scopes, trip_range }`，規則見 mcp-consent.ts。
 *   勾選在消耗授權請求之前驗證，不合規則回 400 DATA_VALIDATION、請求仍可重送。
 * - 授權請求不能再用（不存在、過期、已使用、client 停用或 redirect_uri 取消註冊）一律 410 OAUTH_REQUEST_GONE（#121），
 *   web 依錯誤碼直接顯示過期，不必再 GET 一次判斷。
 * - Consent 沿用舊 consent.ts：key = `${user}:${client}`、TTL 1 年、儲存驗過的 scopes。
 * - needs_consent：MCP OAuth 一律 true（每次都走同意頁，可勾選範圍由使用者決定）；api 任何地方都不會因已有 Consent 而自動核發。
 */
import { AppError, oauthErrorResponse } from '../../../errors';
import { MOBILE_GATE_MESSAGE, mobileClientAllowed } from '../../../lib/mobile-oauth';
import { recordAuthEvent } from '../../../lib/auth-audit';
import { D1Adapter } from '../../../lib/oauth-d1-adapter';
import { loadClientApp, revalidateStoredRequest } from '../../../lib/oauth-server/validate-authorize-request';
import { decideApproval } from '../../../lib/oauth-server/approve-decision';
import { peekAuthRequest, setAuthRequestIntent, takeAuthRequest } from '../../../lib/auth-request';
import { isBiometricButtonHint } from '../../../lib/oauth-contract';
import { buildClientRedirect } from '../../../lib/oauth-redirect';
import { generateOpaqueToken, getAuth, getOidcIssuer } from '../../../lib/utils';
import type { Env } from '../../../env';
import { cimdEnabled } from '../../../lib/oauth-server/authorization-server-metadata';
import { isLoopbackHost } from '../../../lib/oauth-server/cimd';
import { resolveMcpGrant, mcpConsentableScopes, type McpApproveInput, type McpGrant } from '../../../lib/oauth-server/mcp-consent';
import { OauthMisc_AuthRequestApproveBody } from '../../../schemas/oauth-misc';
import { mcpResourceUrl } from '../../../mcp/discovery';

type Ctx = { env: Env; request: Request };
const clientOpts = (c: Ctx) => ({ cimd: cimdEnabled(c.env), request: c.request });
const authorizeCtx = (c: Ctx) => ({ mcpResource: mcpResourceUrl(c.env, c.request) });
function isLoopbackRedirect(uri: string): boolean {
  try {
    return isLoopbackHost(new URL(uri).hostname);
  } catch {
    return false;
  }
}

const CODE_TTL_SEC = 10 * 60; // RFC 6749 §4.1.2 建議短效
const CONSENT_TTL_SEC = 365 * 24 * 60 * 60; // 1 年；使用者在帳號設定手動撤銷
const NO_STORE = { 'cache-control': 'no-store' };

/** 授權請求不能再用（不存在、過期、已使用，或 client／redirect_uri 已失效）：410 專用碼，與勾選錯誤的 DATA_VALIDATION 分開（#121）。 */
const requestGone = () => new AppError('OAUTH_REQUEST_GONE');

function requireUserId(context: { data: unknown }): string {
  const auth = getAuth(context);
  if (!auth) throw new AppError('AUTH_REQUIRED');
  if (!auth.userId) throw new AppError('PERM_DENIED', '授權需要使用者身份');
  return auth.userId;
}

async function needsConsentFor(db: D1Database, userId: string, clientId: string, scopes: string[], prompt: string | null | undefined): Promise<boolean> {
  if (prompt === 'consent') return true;
  const consent = (await new D1Adapter(db, 'Consent').find(`${userId}:${clientId}`)) as { scopes?: string[] } | undefined;
  return !consent || !scopes.every((s) => consent.scopes?.includes(s));
}

export const onRequestGet: PagesFunction<Env> = async (context) => {
  const userId = requireUserId(context);
  const id = (context.params as Record<string, string>).id ?? '';
  const stored = await peekAuthRequest(context.env.DB, id);
  if (!stored) throw requestGone();
  const req = stored.payload;
  const client = await loadClientApp(context.env.DB, req.client_id, clientOpts(context));
  const validated = revalidateStoredRequest(req, client, authorizeCtx(context));
  if (!validated) throw requestGone();

  // MCP OAuth（CIMD）一律要同意：req.scopes 固定是基本範圍，拿它比對既有 Consent 會讓 step-up 申請的新範圍被當成已同意；
  // 核發範圍由使用者每次在同意頁勾選決定（#116）。其餘 client：既有 Consent 涵蓋全部 scope 才免同意。
  const needsConsent = validated.resource ? true : await needsConsentFor(context.env.DB, userId, req.client_id, req.scopes, req.prompt);
  return new Response(JSON.stringify({
    client: {
      client_id: client!.client_id,
      app_name: client!.app_name,
      // CIMD client（MCP OAuth）：品牌資訊來自 client 自己架的 metadata document，未經本站審核
      kind: client!.kind === 'cimd' ? 'mcp_oauth' : 'registered',
    },
    // MCP OAuth：同意頁預設勾選（client 申請的存取範圍＋必勾的 trips:read，#116）；其餘 client：核發的範圍
    scopes: validated.resource ? mcpConsentableScopes(validated.requestedScopes) : req.scopes,
    // MCP 規範要求同意頁清楚顯示回呼網址的主機；只有 localhost 回呼時應加警示（CIMD 無法防 localhost 冒名）
    redirect_host: new URL(validated.redirectUri).host,
    localhost_redirect: isLoopbackRedirect(validated.redirectUri),
    ...(validated.resource ? {
      mcp: { resource: validated.resource, requested_scopes: validated.requestedScopes.filter((s) => s !== 'offline_access'), trip_range: { kind: 'all' } },
    } : {}),
    needs_consent: needsConsent,
    from_app: !!req.biometric_hint,
    biometric_hint: isBiometricButtonHint(req.biometric_hint) ? req.biometric_hint : null,
    expires_at: new Date(stored.expiresAt).toISOString(),
  }), { headers: { 'content-type': 'application/json; charset=utf-8', ...NO_STORE } });
};

/** 記下（或清掉）意圖。條件式 UPDATE：請求已被 approve／deny 搶佔刪除或過期就不會被復活。 */
export const onRequestPostIntent: PagesFunction<Env> = async (context) => {
  const userId = requireUserId(context);
  const id = (context.params as Record<string, string>).id ?? '';
  const body = (await context.request.json().catch(() => null)) as { intent?: unknown } | null;
  const result = await setAuthRequestIntent(context.env.DB, id, body?.intent, userId);
  if (result === 'invalid_intent') throw new AppError('DATA_VALIDATION', 'intent 必須是 enable 或 null');
  if (result === 'gone') throw requestGone();
  return new Response(null, { status: 204, headers: NO_STORE });
};

/** approve 的 body：空的（或沒有任何勾選欄位）→ undefined；不是合法 JSON 或形狀不對 → 400。 */
async function readApproveBody(request: Request): Promise<McpApproveInput | undefined> {
  const text = await request.text();
  if (!text.trim()) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new AppError('DATA_VALIDATION', 'JSON 格式無效');
  }
  const parsed = OauthMisc_AuthRequestApproveBody.safeParse(raw);
  if (!parsed.success) {
    const paths = [...new Set(parsed.error.issues.map((i) => i.path.join('.') || '(body)'))];
    throw new AppError('DATA_VALIDATION', `欄位不正確：${paths.join(', ')}`);
  }
  const { scopes, trip_range } = parsed.data;
  return scopes === undefined && trip_range === undefined ? undefined : { scopes, trip_range };
}

export const onRequestPost: PagesFunction<Env> = async (context) => {
  const userId = requireUserId(context);
  const params = context.params as Record<string, string>;
  const decision = new URL(context.request.url).pathname.endsWith('/deny') ? 'deny' : 'approve';
  const { DB } = context.env;

  // MCP OAuth 的勾選（#116）：在消耗授權請求「之前」驗證，勾錯回 400 時使用者可改了再送
  let mcpGrant: McpGrant | null = null;
  if (decision === 'approve') {
    const input = await readApproveBody(context.request);
    const peeked = await peekAuthRequest(DB, params.id ?? '');
    if (!peeked) throw requestGone();
    if (peeked.payload.resource) {
      mcpGrant = await resolveMcpGrant(DB, userId, peeked.payload.requested_scopes ?? peeked.payload.scopes, input);
    } else if (input) {
      throw new AppError('DATA_VALIDATION', '只有 MCP 授權可以勾選存取範圍與行程範圍');
    }
  }

  // 先搶佔刪除：贏家才繼續（單次使用）
  const req = await takeAuthRequest(DB, params.id ?? '');
  if (!req) throw requestGone();

  // mobile client 的環境閘門（取代舊 consent 的同一段）：在別的環境建立的 request 不能在這裡同意或拒絕
  if (!mobileClientAllowed(context.env, context.request, req.client_id, req.redirect_uri)) {
    return oauthErrorResponse('unauthorized_client', MOBILE_GATE_MESSAGE, 400);
  }

  const validated = revalidateStoredRequest(req, await loadClientApp(DB, req.client_id, clientOpts(context)), authorizeCtx(context));
  if (!validated) throw requestGone(); // client 已停用或 redirect_uri 不再已註冊：不導向任何地方

  const reply = (redirectTo: string) =>
    new Response(JSON.stringify({ redirect_to: redirectTo }), { headers: { 'content-type': 'application/json; charset=utf-8', ...NO_STORE } });

  const outcome = decideApproval({ decision, req, userId });

  if (outcome.kind === 'deny') {
    await recordAuthEvent(DB, context.request, {
      eventType: 'oauth_consent', outcome: 'failure', userId, clientId: validated.client.client_id, failureReason: 'access_denied',
    }, context.env);
    return reply(buildClientRedirect(validated.redirectUri, { iss: getOidcIssuer(context.env, context.request), error: 'access_denied', state: validated.state }));
  }

  // approve：寫入同意（驗過的 scopes；MCP 為使用者勾選的範圍與行程範圍，同 key 覆寫）→ 發 authorization code
  if (validated.resource && !mcpGrant) throw requestGone(); // peek 與 take 之間不可能變；防禦
  const scopes: string[] = mcpGrant ? mcpGrant.scopes : validated.scopes;
  const mcp = validated.resource && mcpGrant ? { resource: validated.resource, tripRange: mcpGrant.tripRange } : null;
  await new D1Adapter(DB, 'Consent').upsert(
    `${userId}:${validated.client.client_id}`,
    {
      user_id: userId, client_id: validated.client.client_id, scopes, grantedAt: Date.now(),
      ...(mcp ? { resource: mcp.resource, trip_range: mcp.tripRange } : {}),
    },
    CONSENT_TTL_SEC,
  );
  await recordAuthEvent(DB, context.request, {
    eventType: 'oauth_consent', outcome: 'success', userId, clientId: validated.client.client_id,
    metadata: { scopes, decision: 'allow', ...(mcp ? { trip_range: mcp.tripRange } : {}) },
  }, context.env);

  const code = generateOpaqueToken();
  await new D1Adapter(DB, 'AuthorizationCode').upsert(code, {
    client_id: validated.client.client_id,
    user_id: userId,
    redirect_uri: validated.redirectUri,
    scopes,
    code_challenge: validated.codeChallenge,
    code_challenge_method: validated.codeChallengeMethod,
    // MCP OAuth：token 的 audience 與使用者勾選的行程範圍（#116）
    ...(mcp ? { aud: mcp.resource, trip_range: mcp.tripRange } : {}),
  }, CODE_TTL_SEC);
  await recordAuthEvent(DB, context.request, {
    eventType: 'oauth_authorize', outcome: 'success', userId, clientId: validated.client.client_id,
    metadata: { scopes, redirect_uri: validated.redirectUri },
  }, context.env);

  return reply(buildClientRedirect(validated.redirectUri, {
    iss: getOidcIssuer(context.env, context.request),
    code, state: validated.state,
    biometricIntent: outcome.biometricIntent, // 旗標只由 server 依存下的意圖決定（見 approve-decision）
  }));
};
