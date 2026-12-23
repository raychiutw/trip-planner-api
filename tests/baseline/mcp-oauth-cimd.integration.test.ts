/**
 * MCP OAuth：CIMD 註冊與 audience 綁定（#113、ADR-0014）。
 *
 * 走 HTTP 邊界，用官方 `@modelcontextprotocol/client` 的 OAuth 流程（Claude Code 走的同一套）：
 * 401 → PRM → 授權伺服器探索 → CIMD（client_id 是 metadata document 的網址）→ 授權碼＋PKCE＋resource
 * → 同意頁（web 用的 JSON 端點）→ 換 token → 呼叫 `listMyTrips`。
 *
 * 授權伺服器抓 metadata document 用全域 fetch，這裡以 vi.stubGlobal 換成假的 Claude Code 文件
 * （內容與 https://claude.ai/oauth/claude-code-client-metadata 實際回應相同）。
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import {
  Client,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type OAuthClientProvider,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
} from '@modelcontextprotocol/client';
import { createTestDb, disposeMiniflare } from './setup';
import { mockEnv, seedTrip, userIdFor } from './helpers';
import { sessionFor } from './account-session-helper';
import { createApi, type Api } from './http';
import { hashPassword } from '../../src/lib/password';
import { newKey, proof } from '../support/dpop';
import { tokenId } from '../support/oauth-token';

const ORIGIN = 'https://test.com';
const MCP_URL = `${ORIGIN}/mcp`;
const CLAUDE_CODE_CIMD = 'https://claude.ai/oauth/claude-code-client-metadata';
const CLAUDE_CODE_DOC = {
  client_id: CLAUDE_CODE_CIMD,
  client_name: 'Claude Code',
  client_uri: 'https://claude.ai',
  redirect_uris: ['http://localhost/callback', 'http://127.0.0.1/callback'],
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
  token_endpoint_auth_method: 'none',
};
const OWNER = 'cimd-owner@test.com';
const OTHER = 'cimd-other@test.com';
const TRIP_MINE = 'cimd-trip-mine';
const TRIP_OTHER = 'cimd-trip-other';

let db: D1Database;
let api: Api;
let session: string;
/** 授權伺服器抓 metadata document 的紀錄（驗證快取與 SSRF 用）。 */
let cimdFetches: string[];
let cimdDocs: Map<string, { body: unknown; headers?: Record<string, string>; status?: number }>;

beforeAll(async () => {
  db = await createTestDb();
  api = createApi({ env: mockEnv(db, { PUBLIC_ORIGIN: ORIGIN, MCP_CIMD_ENABLED: 'true' }) });
  await seedTrip(db, { id: TRIP_MINE, owner: OWNER, published: 0 });
  await seedTrip(db, { id: TRIP_OTHER, owner: OTHER, published: 0 });
  session = (await sessionFor(db, OWNER, userIdFor(OWNER))).bearer;
});

beforeEach(async () => {
  cimdFetches = [];
  cimdDocs = new Map([[CLAUDE_CODE_CIMD, { body: CLAUDE_CODE_DOC, headers: { 'cache-control': 'public, max-age=300' } }]]);
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    cimdFetches.push(url);
    const doc = cimdDocs.get(url);
    if (!doc) return new Response('not found', { status: 404 });
    return new Response(JSON.stringify(doc.body), { status: doc.status ?? 200, headers: { 'content-type': 'application/json', ...doc.headers } });
  });
  await db.prepare('DELETE FROM oauth_cimd_clients').run();
  await db.prepare('DELETE FROM rate_limit_buckets').run();
  await db.prepare("DELETE FROM oauth_models WHERE json_extract(payload, '$.client_id') LIKE 'https://%'").run();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

afterAll(async () => {
  await disposeMiniflare();
});

/** 官方 client 的 fetch：一律打進程內的 app。 */
const viaApi = (input: string | URL | Request, init?: RequestInit) => api.fetch(new Request(input, init));

/** Claude Code 形狀的 OAuthClientProvider：CIMD client_id、loopback 回呼（帶 port）。 */
class ClaudeCodeLikeProvider implements OAuthClientProvider {
  clientMetadataUrl = CLAUDE_CODE_CIMD;
  authorizationUrl?: URL;
  private info?: StoredOAuthClientInformation;
  private saved?: StoredOAuthTokens;
  private verifier = '';
  constructor(private readonly redirect = 'http://localhost:53682/callback') {}
  get redirectUrl() { return this.redirect; }
  get clientMetadata() {
    return {
      client_name: 'Claude Code',
      redirect_uris: [this.redirect],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }
  clientInformation() { return this.info; }
  saveClientInformation(info: StoredOAuthClientInformation) { this.info = info; }
  tokens() { return this.saved; }
  saveTokens(tokens: StoredOAuthTokens) { this.saved = tokens; }
  redirectToAuthorization(url: URL) { this.authorizationUrl = url; }
  saveCodeVerifier(v: string) { this.verifier = v; }
  codeVerifier() { return this.verifier; }
}

function transportFor(provider: OAuthClientProvider): StreamableHTTPClientTransport {
  return new StreamableHTTPClientTransport(new URL(MCP_URL), { authProvider: provider, fetch: viaApi });
}

/** 使用者在瀏覽器裡做的事：打開授權網址 → web 同意頁 → 按「允許」，回傳導回 client 的網址。 */
async function approveInBrowser(authorizationUrl: URL, bearer = session): Promise<URL> {
  const res = await api.fetch(new Request(authorizationUrl));
  expect(res.status).toBe(302);
  const consentPage = new URL(res.headers.get('Location')!);
  const requestId = consentPage.searchParams.get('request_id')!;
  expect(requestId).toBeTruthy();
  const approve = await api.request('POST', `/api/oauth/authorize/requests/${requestId}/approve`, { bearer });
  expect(approve.status).toBe(200);
  return new URL(((await approve.json()) as { redirect_to: string }).redirect_to);
}

/** 完整跑一次授權，回傳拿到 token 的 provider。 */
async function authorize(provider = new ClaudeCodeLikeProvider()): Promise<ClaudeCodeLikeProvider> {
  const client = new Client({ name: 'claude-code-like', version: '1.0.0' });
  const transport = transportFor(provider);
  await expect(client.connect(transport)).rejects.toBeInstanceOf(UnauthorizedError);
  const callback = await approveInBrowser(provider.authorizationUrl!);
  await transport.finishAuth(callback.searchParams);
  return provider;
}

describe('CIMD＋授權碼＋PKCE → listMyTrips（官方 client 的 OAuth 流程）', () => {
  it('Claude Code 形狀的 client 完成授權，拿 token 呼叫 listMyTrips 只看到自己的行程', async () => {
    const provider = await authorize();

    const authUrl = provider.authorizationUrl!;
    expect(authUrl.searchParams.get('client_id')).toBe(CLAUDE_CODE_CIMD);
    expect(authUrl.searchParams.get('resource')).toBe(MCP_URL);
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');

    const tokens = provider.tokens()!;
    expect(tokens.scope).toBe('trips:read');
    expect(tokens.expires_in).toBe(3600);
    expect(tokens.refresh_token).toBeTruthy();

    const client = new Client({ name: 'claude-code-like', version: '1.0.0' });
    await client.connect(transportFor(provider));
    const result = await client.callTool({ name: 'listMyTrips', arguments: {} });
    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as { trips: Array<{ tripId: string }> }).trips.map((t) => t.tripId)).toEqual([TRIP_MINE]);
    await client.close();
  });
});

// ───────── 以下用原始 HTTP 驗證邊界條件 ─────────

const CALLBACK = 'http://127.0.0.1:41234/callback';

async function pkcePair(): Promise<{ verifier: string; challenge: string }> {
  const verifier = `v-${crypto.randomUUID()}-${crypto.randomUUID()}`;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const challenge = btoa(String.fromCharCode(...digest)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return { verifier, challenge };
}

function authorizeUrl(params: Record<string, string | undefined>, extraResource?: string): URL {
  const url = new URL(`${ORIGIN}/api/oauth/authorize`);
  const defaults: Record<string, string> = {
    response_type: 'code', client_id: CLAUDE_CODE_CIMD, redirect_uri: CALLBACK, scope: 'trips:read offline_access',
    state: 'st-1', code_challenge_method: 'S256', resource: MCP_URL,
  };
  for (const [k, v] of Object.entries({ ...defaults, ...params })) if (v !== undefined) url.searchParams.set(k, v);
  if (extraResource) url.searchParams.append('resource', extraResource);
  return url;
}

/** 走到發 code 為止（不經 SDK），回傳 code 與 verifier。 */
async function codeFor(params: Record<string, string | undefined> = {}): Promise<{ code: string; verifier: string; redirect: URL }> {
  const { verifier, challenge } = await pkcePair();
  const redirect = await approveInBrowser(authorizeUrl({ code_challenge: challenge, ...params }));
  return { code: redirect.searchParams.get('code')!, verifier, redirect };
}

async function tokenRequest(form: Record<string, string>, headers: Record<string, string> = {}): Promise<Response> {
  return api.request('POST', '/api/oauth/token', { form: { client_id: CLAUDE_CODE_CIMD, ...form }, headers });
}

async function tokensFor(params: Record<string, string | undefined> = {}): Promise<{ access_token: string; refresh_token: string; expires_in: number; scope: string }> {
  const { code, verifier } = await codeFor(params);
  const res = await tokenRequest({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: params.redirect_uri ?? CALLBACK, resource: MCP_URL });
  expect(res.status).toBe(200);
  return res.json() as never;
}

function mcpInit(token: string): Request {
  return new Request(MCP_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
  });
}

describe('audience：MCP OAuth token 只能用在 /mcp', () => {
  it('MCP OAuth token 打 /mcp 成功、打 /api/* → 401', async () => {
    const { access_token } = await tokensFor();
    expect((await api.fetch(mcpInit(access_token))).status).toBe(200);
    expect((await api.get('/api/my-trips', { bearer: access_token })).status).toBe(401);
    expect((await api.get('/api/account/connected-apps', { bearer: access_token })).status).toBe(401);
  });

  it('換 token 時 resource 不符 → invalid_target；沒帶 resource → invalid_target', async () => {
    const a = await codeFor();
    const wrong = await tokenRequest({ grant_type: 'authorization_code', code: a.code, code_verifier: a.verifier, redirect_uri: CALLBACK, resource: `${ORIGIN}/api` });
    expect(wrong.status).toBe(400);
    expect(((await wrong.json()) as { error: string }).error).toBe('invalid_target');
    const missing = await tokenRequest({ grant_type: 'authorization_code', code: a.code, code_verifier: a.verifier, redirect_uri: CALLBACK });
    expect(((await missing.json()) as { error: string }).error).toBe('invalid_target');
  });

  it('resource 的 scheme／host 大小寫不同仍視為同一個', async () => {
    const a = await codeFor({ resource: 'HTTPS://TEST.COM/mcp' });
    const res = await tokenRequest({ grant_type: 'authorization_code', code: a.code, code_verifier: a.verifier, redirect_uri: CALLBACK, resource: MCP_URL });
    expect(res.status).toBe(200);
  });
});

describe('token endpoint 限流：CIMD client_id 是所有使用者共用的公開字串，不能拿來當 bucket', () => {
  it('有人用同一個 CIMD client_id 送 120 次垃圾 refresh（分散 IP）→ 其他使用者的 refresh 仍然成功', async () => {
    const t = await tokensFor();
    for (let i = 0; i < 120; i++) {
      const res = await tokenRequest({ grant_type: 'refresh_token', refresh_token: `garbage-${i}` }, { 'CF-Connecting-IP': `198.51.100.${i}` });
      expect(res.status).toBe(400);
    }
    const res = await tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh_token }, { 'CF-Connecting-IP': '203.0.113.9' });
    expect(res.status).toBe(200);
  });

  it('同一張 refresh token 被狂送 → 那一張被限流（429），bucket key 不含 token 明文', async () => {
    const t = await tokensFor();
    let last = 0;
    for (let i = 0; i < 110; i++) {
      last = (await tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh_token }, { 'CF-Connecting-IP': `198.51.100.${i}` })).status;
    }
    expect(last).toBe(429);
    const leaked = await db.prepare('SELECT COUNT(*) AS n FROM rate_limit_buckets WHERE instr(bucket_key, ?) > 0').bind(t.refresh_token).first<{ n: number }>();
    expect(leaked!.n).toBe(0);
  });
});

describe('token endpoint 每 IP 限流（#115）：已快取的 CIMD client 走寬鬆的 (client_id, IP) 額度', () => {
  const garbageRefresh = (i: number, ip: string, clientId = CLAUDE_CODE_CIMD) =>
    api.request('POST', '/api/oauth/token', { form: { client_id: clientId, grant_type: 'refresh_token', refresh_token: `garbage-${i}` }, headers: { 'CF-Connecting-IP': ip } });

  it('共用出口 IP：已快取的 CIMD client 一分鐘超過 50 次不會被鎖，同一 IP 上的合法 refresh 仍成功', async () => {
    const t = await tokensFor();
    const ip = '203.0.113.50';
    for (let i = 0; i < 120; i++) expect((await garbageRefresh(i, ip)).status).toBe(400);
    const res = await tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh_token }, { 'CF-Connecting-IP': ip });
    expect(res.status).toBe(200);
  });

  it('冒用 claude.ai 的 client_id 送垃圾：只用掉攻擊者自己 IP 的額度（超過 300 次後鎖 60 秒），其他 IP 不受影響', async () => {
    const t = await tokensFor();
    const attacker = '198.51.100.66';
    // 與既有限流語意相同：先檢查再計數，第 301 次計數時上鎖，第 302 次起 429
    for (let i = 0; i < 301; i++) expect((await garbageRefresh(i, attacker)).status).toBe(400);
    const blocked = await garbageRefresh(301, attacker);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(Number(blocked.headers.get('retry-after'))).toBeLessThanOrEqual(60);
    // 攻擊者連自己的合法 token 也被擋；別的 IP 上的使用者照常
    expect((await tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh_token }, { 'CF-Connecting-IP': attacker })).status).toBe(429);
    expect((await tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh_token }, { 'CF-Connecting-IP': '203.0.113.51' })).status).toBe(200);
  });

  it('未快取的 CIMD 網址維持每 IP 50 次（超過後鎖 5 分鐘），對外抓取次數受同一額度限制', async () => {
    const evil = 'https://evil.example/cimd-doc';
    const ip = '198.51.100.77';
    for (let i = 0; i < 51; i++) expect((await garbageRefresh(i, ip, evil)).status).toBe(401);
    const blocked = await garbageRefresh(51, ip, evil);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(60);
    expect(cimdFetches.filter((u) => u === evil)).toHaveLength(51);
  });

  it('快取已過期的 CIMD client 視為未快取（走嚴格額度）：判斷在對外抓取之前', async () => {
    await tokensFor();
    await db.prepare('UPDATE oauth_cimd_clients SET expires_at = 0').run();
    cimdDocs.set(CLAUDE_CODE_CIMD, { body: {}, status: 503 }); // 重抓一直失敗 → 快取一直是過期的
    const ip = '198.51.100.78';
    for (let i = 0; i < 51; i++) expect((await garbageRefresh(i, ip)).status).toBe(400);
    expect((await garbageRefresh(51, ip)).status).toBe(429);
  });

  it('同一 IP 的嚴格額度被未快取網址打滿鎖住後，已快取的 CIMD client 仍可 refresh', async () => {
    const t = await tokensFor();
    const ip = '198.51.100.79';
    for (let i = 0; i < 52; i++) await garbageRefresh(i, ip, 'https://evil.example/other-doc');
    expect((await garbageRefresh(99, ip, 'https://evil.example/other-doc')).status).toBe(429);
    expect((await tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh_token }, { 'CF-Connecting-IP': ip })).status).toBe(200);
  });

  it('攻擊者自架多份 CIMD 文件：同一 IP 合計所有已快取 CIMD client 超過 1000 次／分 → 鎖 60 秒、記 security event，其他 IP 不受影響', async () => {
    await db.prepare("DELETE FROM auth_audit_log WHERE event_type = 'rate_limited'").run();
    const docs = [1, 2, 3, 4].map((n) => `https://attacker.example/cimd-${n}`);
    for (const [n, url] of docs.entries()) {
      cimdDocs.set(url, { body: { ...CLAUDE_CODE_DOC, client_id: url }, headers: { 'cache-control': 'public, max-age=300' } });
      // 從別的 IP 先送一次，讓授權伺服器抓取並快取文件
      expect((await garbageRefresh(0, `192.0.2.${n + 1}`, url)).status).toBe(400);
    }
    const t = await tokensFor();
    const attacker = '198.51.100.90';
    // 每個 client 各 250 次，都在 (client_id, IP) 的 300 次以內；合計第 1001 次計數時上鎖，第 1002 次起 429
    for (let i = 0; i < 1001; i++) expect((await garbageRefresh(i, attacker, docs[i % 4])).status).toBe(400);
    const blocked = await garbageRefresh(9999, attacker, docs[0]);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(Number(blocked.headers.get('retry-after'))).toBeLessThanOrEqual(60);
    // 合計額度鎖住的是整個 IP 的已快取 CIMD 流量（含 claude.ai）；其他 IP 照常
    expect((await tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh_token }, { 'CF-Connecting-IP': attacker })).status).toBe(429);
    expect((await tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh_token }, { 'CF-Connecting-IP': '203.0.113.52' })).status).toBe(200);
    const rows = (await db.prepare("SELECT failure_reason FROM auth_audit_log WHERE event_type = 'rate_limited' AND outcome = 'failure'").all<{ failure_reason: string }>()).results;
    expect(rows.map((r) => r.failure_reason)).toContain('oauth_token_cimd_ip_total');
  }, 60_000);

  it('token endpoint 的 429 依額度種類記成 security event（rate_limited）', async () => {
    await db.prepare("DELETE FROM auth_audit_log WHERE event_type = 'rate_limited'").run();
    await tokensFor();
    for (let i = 0; i < 302; i++) await garbageRefresh(i, '198.51.100.80');
    for (let i = 0; i < 52; i++) await garbageRefresh(i, '198.51.100.81', 'https://evil.example/third-doc');
    const rows = (await db.prepare("SELECT failure_reason, client_id FROM auth_audit_log WHERE event_type = 'rate_limited' AND outcome = 'failure' ORDER BY id").all<{ failure_reason: string; client_id: string | null }>()).results;
    expect(rows).toEqual([
      { failure_reason: 'oauth_token_cimd_client_ip', client_id: CLAUDE_CODE_CIMD },
      { failure_reason: 'oauth_token_ip', client_id: null },
    ]);
  });
});

describe('DPoP：MCP grant 一律核發 Bearer（/mcp 只收 Bearer）', () => {
  const TOKEN_URL = `${ORIGIN}/api/oauth/token`;

  it('換 code 帶有效的 DPoP proof → token_type Bearer、不綁金鑰，打 /mcp 成功；refresh 帶 proof 也一樣', async () => {
    const key = await newKey();
    const a = await codeFor();
    const res = await tokenRequest(
      { grant_type: 'authorization_code', code: a.code, code_verifier: a.verifier, redirect_uri: CALLBACK, resource: MCP_URL },
      { DPoP: await proof(key, { htu: TOKEN_URL }) },
    );
    expect(res.status).toBe(200);
    const first = await res.json() as { access_token: string; refresh_token: string; token_type: string };
    expect(first.token_type).toBe('Bearer');
    expect((await api.fetch(mcpInit(first.access_token))).status).toBe(200);

    const r = await tokenRequest({ grant_type: 'refresh_token', refresh_token: first.refresh_token }, { DPoP: await proof(key, { htu: TOKEN_URL }) });
    expect(r.status).toBe(200);
    const second = await r.json() as { access_token: string; refresh_token: string; token_type: string };
    expect(second.token_type).toBe('Bearer');
    expect((await api.fetch(mcpInit(second.access_token))).status).toBe(200);
    // 沒綁金鑰：之後不帶 proof 也能 refresh
    expect((await tokenRequest({ grant_type: 'refresh_token', refresh_token: second.refresh_token })).status).toBe(200);
  });
});

describe('/authorize：resource 與回呼網址', () => {
  const errorOf = (res: Response) => new URL(res.headers.get('Location')!).searchParams.get('error');

  it('沒帶 resource、resource 不是 /mcp、帶兩個 resource → 導回 client，error=invalid_target', async () => {
    for (const url of [authorizeUrl({ resource: undefined, code_challenge: 'c' }), authorizeUrl({ resource: `${ORIGIN}/api`, code_challenge: 'c' }), authorizeUrl({ code_challenge: 'c' }, `${ORIGIN}/other`)]) {
      const res = await api.fetch(new Request(url));
      expect(res.status).toBe(302);
      expect(errorOf(res)).toBe('invalid_target');
    }
  });

  it('預先註冊的 client 帶 resource=/mcp：忽略 resource 照常授權（不影響既有 client），token 不帶 audience，打 /mcp 仍是 401', async () => {
    await db.prepare(`INSERT OR REPLACE INTO client_apps (client_id, client_type, app_name, redirect_uris, allowed_scopes, status)
      VALUES ('cimd-reg-partner', 'public', 'Partner', ?, ?, 'active')`).bind(JSON.stringify(['https://partner.example/cb']), JSON.stringify(['openid'])).run();
    const { verifier, challenge } = await pkcePair();
    // 兩個 resource 也一樣忽略
    const redirect = await approveInBrowser(authorizeUrl({ client_id: 'cimd-reg-partner', redirect_uri: 'https://partner.example/cb', scope: 'openid', code_challenge: challenge }, `${ORIGIN}/other`));
    const code = redirect.searchParams.get('code')!;
    expect(code).toBeTruthy();
    const partnerToken = (form: Record<string, string>) => api.request('POST', '/api/oauth/token', { form: { client_id: 'cimd-reg-partner', ...form } });
    const res = await partnerToken({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: 'https://partner.example/cb', resource: MCP_URL });
    expect(res.status).toBe(200);
    const t = await res.json() as { access_token: string; refresh_token: string };
    expect((await api.fetch(mcpInit(t.access_token))).status).toBe(401);

    const r = await partnerToken({ grant_type: 'refresh_token', refresh_token: t.refresh_token, resource: MCP_URL });
    expect(r.status).toBe(200);
    const t2 = await r.json() as { access_token: string };
    expect((await api.fetch(mcpInit(t2.access_token))).status).toBe(401);
  });

  it('loopback 回呼忽略 port（localhost 與 127.0.0.1）；路徑不同、https 的 localhost、不在文件裡的網址 → 400', async () => {
    for (const ok of ['http://localhost:1/callback', 'http://127.0.0.1:65000/callback', 'http://localhost/callback']) {
      const res = await api.fetch(new Request(authorizeUrl({ redirect_uri: ok, code_challenge: 'c' })));
      expect(new URL(res.headers.get('Location')!).pathname).toBe('/oauth/authorize');
    }
    for (const bad of ['http://localhost:1/other', 'https://localhost/callback', 'https://evil.example/callback', 'http://127.0.0.1.evil.example/callback']) {
      const res = await api.fetch(new Request(authorizeUrl({ redirect_uri: bad, code_challenge: 'c' })));
      expect(res.status).toBe(400);
    }
  });

  it('claude.ai 網頁版：文件列的 https 回呼精確比對', async () => {
    const WEB_CIMD = 'https://claude.ai/oauth/mcp-oauth-client-metadata';
    cimdDocs.set(WEB_CIMD, { body: { client_id: WEB_CIMD, client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'], token_endpoint_auth_method: 'none' } });
    const ok = await api.fetch(new Request(authorizeUrl({ client_id: WEB_CIMD, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code_challenge: 'c' })));
    expect(ok.status).toBe(302);
    expect(new URL(ok.headers.get('Location')!).pathname).toBe('/oauth/authorize');
    const bad = await api.fetch(new Request(authorizeUrl({ client_id: WEB_CIMD, redirect_uri: 'https://claude.ai/api/mcp/auth_callback2', code_challenge: 'c' })));
    expect(bad.status).toBe(400);
  });

  it('approve 沒帶勾選時只核發 trips:read（即使申請更多範圍）', async () => {
    const t = await tokensFor({ scope: 'trips:read trips:write favorites:read offline_access' });
    expect(t.scope).toBe('trips:read');
  });

  it('申請不存在的範圍 → invalid_scope', async () => {
    const res = await api.fetch(new Request(authorizeUrl({ scope: 'trips:read admin', code_challenge: 'c' })));
    expect(errorOf(res)).toBe('invalid_scope');
  });
});

describe('CIMD metadata document 的驗證與 SSRF 防護', () => {
  const BAD = 'https://bad-client.example/meta.json';
  const status = async (clientId: string) => (await api.fetch(new Request(authorizeUrl({ client_id: clientId, code_challenge: 'c' })))).status;

  it('文件的 client_id 與網址不同 → 400，不寫快取', async () => {
    cimdDocs.set(BAD, { body: { ...CLAUDE_CODE_DOC, client_id: 'https://bad-client.example/other.json' } });
    expect(await status(BAD)).toBe(400);
    expect(await db.prepare('SELECT COUNT(*) AS n FROM oauth_cimd_clients').first<{ n: number }>()).toEqual({ n: 0 });
  });

  it.each([
    ['缺 client_name', { client_name: undefined }],
    ['缺 redirect_uris', { redirect_uris: undefined }],
    ['含 client_secret', { client_secret: 's' }],
    ['token_endpoint_auth_method 不是 none', { token_endpoint_auth_method: 'client_secret_post' }],
    ['回呼網址是非 loopback 的 http', { redirect_uris: ['http://evil.example/cb'] }],
  ])('文件無效（%s）→ 400', async (_label, patch) => {
    cimdDocs.set(BAD, { body: { ...CLAUDE_CODE_DOC, client_id: BAD, ...patch } });
    expect(await status(BAD)).toBe(400);
  });

  it('文件超過 5 KiB、回 3xx 轉址、回 404 → 400', async () => {
    cimdDocs.set(BAD, { body: { ...CLAUDE_CODE_DOC, client_id: BAD, padding: 'x'.repeat(6000) } });
    expect(await status(BAD)).toBe(400);
    cimdDocs.set(BAD, { body: {}, status: 302, headers: { location: 'http://169.254.169.254/' } });
    expect(await status(BAD)).toBe(400);
    expect(cimdFetches.filter((u) => u.includes('169.254'))).toEqual([]);
    cimdDocs.delete(BAD);
    expect(await status(BAD)).toBe(400);
  });

  it.each([
    'http://claude.ai/oauth/claude-code-client-metadata',
    'https://127.0.0.1/meta.json',
    'https://[::1]/meta.json',
    'https://localhost/meta.json',
    'https://metadata.internal/meta.json',
    'https://intranet/meta.json',
    'https://claude.ai:8443/meta.json',
    'https://claude.ai/',
    'https://claude.ai/a/../meta.json',
    'https://user:pw@claude.ai/meta.json',
    'https://claude.ai/meta.json?x=1',
  ])('不合格或指向內網的 client_id（%s）不對外連線，回 400', async (clientId) => {
    expect(await status(clientId)).toBe(400);
    expect(cimdFetches).toEqual([]);
  });

  it('依 Cache-Control 快取：快取期間第二次授權不重抓', async () => {
    expect(await status(CLAUDE_CODE_CIMD)).toBe(302);
    expect(await status(CLAUDE_CODE_CIMD)).toBe(302);
    expect(cimdFetches.filter((u) => u === CLAUDE_CODE_CIMD)).toHaveLength(1);
  });

  it('MCP_CIMD_ENABLED 未開 → CIMD client 視為未知 client（400），不連線', async () => {
    const off = createApi({ env: mockEnv(db, { PUBLIC_ORIGIN: ORIGIN }) });
    const res = await off.fetch(new Request(authorizeUrl({ code_challenge: 'c' })));
    expect(res.status).toBe(400);
    expect(cimdFetches).toEqual([]);
  });
});

describe('CIMD 快取過期後重抓失敗：/token、/revoke 退回曾驗證過的快取，/authorize 維持嚴格', () => {
  const expireCache = () => db.prepare('UPDATE oauth_cimd_clients SET expires_at = 0').run();
  const docDown = () => cimdDocs.set(CLAUDE_CODE_CIMD, { body: {}, status: 503 });

  it('refresh：重抓失敗 → 用過期的快取，refresh 成功', async () => {
    const t = await tokensFor();
    await expireCache();
    docDown();
    const res = await tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh_token });
    expect(res.status).toBe(200);
    expect(cimdFetches).toContain(CLAUDE_CODE_CIMD);
  });

  it('refresh：與 /authorize 共用的每 IP 抓取配額已用完 → 仍會重抓，且不計入該配額', async () => {
    const t = await tokensFor();
    await expireCache();
    const ip = '203.0.113.77';
    const now = Date.now();
    await db.prepare('INSERT OR REPLACE INTO rate_limit_buckets (bucket_key, count, window_start, locked_until) VALUES (?, ?, ?, ?)')
      .bind(`cimd-fetch:ip:${ip}`, 31, now, now + 60_000).run();
    cimdFetches = [];
    const res = await tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh_token }, { 'CF-Connecting-IP': ip });
    expect(res.status).toBe(200);
    expect(cimdFetches).toEqual([CLAUDE_CODE_CIMD]);
    const bucket = await db.prepare('SELECT count FROM rate_limit_buckets WHERE bucket_key = ?').bind(`cimd-fetch:ip:${ip}`).first<{ count: number }>();
    expect(bucket!.count).toBe(31);
  });

  it('revoke：重抓失敗 → 用過期的快取，撤銷成功', async () => {
    const t = await tokensFor();
    await expireCache();
    docDown();
    const res = await api.request('POST', '/api/oauth/revoke', { form: { client_id: CLAUDE_CODE_CIMD, token: t.refresh_token, token_type_hint: 'refresh_token' } });
    expect(res.status).toBe(200);
    expect((await api.fetch(mcpInit(t.access_token))).status).toBe(401);
  });

  it('/authorize：快取過期且重抓失敗 → 400（必須有新鮮文件）', async () => {
    await tokensFor();
    await expireCache();
    docDown();
    const res = await api.fetch(new Request(authorizeUrl({ code_challenge: 'c' })));
    expect(res.status).toBe(400);
  });

  it('從沒驗證過（沒有快取）且抓不到 → /token 仍是 invalid_client', async () => {
    docDown();
    const res = await tokenRequest({ grant_type: 'refresh_token', refresh_token: 'whatever' });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: string }).error).toBe('invalid_client');
  });
});

describe('同意頁資料', () => {
  it('GET requests/:id 回 client 名稱、回呼主機、localhost 警示與 MCP 資訊', async () => {
    const res = await api.fetch(new Request(authorizeUrl({ code_challenge: 'c', scope: 'trips:read trips:write offline_access' })));
    const id = new URL(res.headers.get('Location')!).searchParams.get('request_id')!;
    const info = await (await api.get(`/api/oauth/authorize/requests/${id}`, { bearer: session })).json() as Record<string, unknown>;
    expect(info.client).toEqual({ client_id: CLAUDE_CODE_CIMD, app_name: 'Claude Code', kind: 'mcp_oauth' });
    expect(info.scopes).toEqual(['trips:read', 'trips:write']);
    expect(info.redirect_host).toBe('127.0.0.1:41234');
    expect(info.localhost_redirect).toBe(true);
    expect(info.mcp).toEqual({ resource: MCP_URL, requested_scopes: ['trips:read', 'trips:write'], trip_range: { kind: 'all' } });
  });

  it('client-info 對 CIMD client 只讀快取（不對外連線）', async () => {
    const before = await api.get(`/api/oauth/client-info?client_id=${encodeURIComponent(CLAUDE_CODE_CIMD)}`);
    expect(before.status).toBe(404);
    expect(cimdFetches).toEqual([]);
    await api.fetch(new Request(authorizeUrl({ code_challenge: 'c' })));
    const after = await api.get(`/api/oauth/client-info?client_id=${encodeURIComponent(CLAUDE_CODE_CIMD)}`);
    expect(await after.json()).toEqual({ app_name: 'Claude Code', app_description: null, app_logo_url: null, homepage_url: 'https://claude.ai' });
  });
});

describe('access token 1 小時；refresh token 每次換新、閒置 90 天失效', () => {
  const DAY = 24 * 60 * 60 * 1000;
  afterEach(() => { vi.useRealTimers(); });

  const refresh = (refresh_token: string, extra: Record<string, string> = {}) => tokenRequest({ grant_type: 'refresh_token', refresh_token, ...extra });

  it('換 code 與 refresh 的 expires_in 都是 3600；refresh 換新的一張，新 access token 仍只能用在 /mcp', async () => {
    const first = await tokensFor();
    expect(first.expires_in).toBe(3600);
    const res = await refresh(first.refresh_token, { resource: MCP_URL, scope: 'trips:read offline_access' });
    expect(res.status).toBe(200);
    const second = await res.json() as typeof first;
    expect(second.expires_in).toBe(3600);
    expect(second.refresh_token).not.toBe(first.refresh_token);
    expect(second.scope).toBe('trips:read');
    expect((await api.fetch(mcpInit(second.access_token))).status).toBe(200);
    expect((await api.get('/api/my-trips', { bearer: second.access_token })).status).toBe(401);
  });

  it('access token 1 小時後失效', async () => {
    const t = await tokensFor();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 61 * 60 * 1000);
    expect((await api.fetch(mcpInit(t.access_token))).status).toBe(401);
  });

  it('舊 refresh token 再用一次 → 整個 grant 撤銷（reuse 偵測）', async () => {
    const first = await tokensFor();
    const second = await (await refresh(first.refresh_token)).json() as { access_token: string; refresh_token: string };
    const reuse = await refresh(first.refresh_token);
    expect(reuse.status).toBe(400);
    expect((await api.fetch(mcpInit(second.access_token))).status).toBe(401);
    expect((await refresh(second.refresh_token)).status).toBe(400);
  });

  it('refresh 帶不同的 resource → invalid_target', async () => {
    const t = await tokensFor();
    const res = await refresh(t.refresh_token, { resource: `${ORIGIN}/api` });
    expect(((await res.json()) as { error: string }).error).toBe('invalid_target');
  });

  it('閒置 89 天仍可 refresh（並重新起算）；閒置超過 90 天失效', async () => {
    const t = await tokensFor();
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.now();
    vi.setSystemTime(start + 89 * DAY);
    const r1 = await refresh(t.refresh_token);
    expect(r1.status).toBe(200);
    const next = await r1.json() as { refresh_token: string };
    vi.setSystemTime(start + 89 * DAY + 89 * DAY);
    const r2 = await refresh(next.refresh_token);
    expect(r2.status).toBe(200);
    const last = await r2.json() as { refresh_token: string };
    vi.setSystemTime(start + 178 * DAY + 91 * DAY);
    expect((await refresh(last.refresh_token)).status).toBe(400);
  });
});

describe('即時失效：停權、撤銷（已連結的應用、RFC 7009）', () => {
  it('使用者停權 → MCP OAuth token 立即 401', async () => {
    const SUSP = 'cimd-susp@test.com';
    const s = (await sessionFor(db, SUSP, userIdFor(SUSP))).bearer;
    const { verifier, challenge } = await pkcePair();
    const redirect = await approveInBrowser(authorizeUrl({ code_challenge: challenge }), s);
    const t = await (await tokenRequest({ grant_type: 'authorization_code', code: redirect.searchParams.get('code')!, code_verifier: verifier, redirect_uri: CALLBACK, resource: MCP_URL })).json() as { access_token: string };
    expect((await api.fetch(mcpInit(t.access_token))).status).toBe(200);
    await db.prepare("UPDATE users SET status = 'suspended' WHERE id = ?").bind(userIdFor(SUSP)).run();
    expect((await api.fetch(mcpInit(t.access_token))).status).toBe(401);
  });

  it('刪除帳號 → MCP OAuth token 與 refresh token 立即失效', async () => {
    const DELETED = 'cimd-deleted@test.com';
    const uid = userIdFor(DELETED);
    const password = 'correct-horse-battery';
    const s = (await sessionFor(db, DELETED, uid)).bearer;
    await db.prepare(`INSERT INTO auth_identities (user_id, provider, provider_user_id, password_hash, password_algo) VALUES (?, 'local', ?, ?, 'pbkdf2')`)
      .bind(uid, DELETED, await hashPassword(password)).run();
    const { verifier, challenge } = await pkcePair();
    const redirect = await approveInBrowser(authorizeUrl({ code_challenge: challenge }), s);
    const t = await (await tokenRequest({ grant_type: 'authorization_code', code: redirect.searchParams.get('code')!, code_verifier: verifier, redirect_uri: CALLBACK, resource: MCP_URL })).json() as { access_token: string; refresh_token: string };
    expect((await api.fetch(mcpInit(t.access_token))).status).toBe(200);
    expect((await api.request('DELETE', '/api/account', { bearer: s, json: { password } })).status).toBe(200);
    expect((await api.fetch(mcpInit(t.access_token))).status).toBe(401);
    expect((await tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh_token })).status).toBe(400);
  });

  it('「已連結的應用」列出 MCP client（名稱、存取範圍、行程範圍），撤銷後 token 立即 401', async () => {
    const t = await tokensFor();
    const list = await (await api.get('/api/account/connected-apps', { bearer: session })).json() as { apps: Array<Record<string, unknown>> };
    const app = list.apps.find((a) => a.client_id === CLAUDE_CODE_CIMD);
    expect(app).toMatchObject({
      client_id: CLAUDE_CODE_CIMD, app_name: 'Claude Code', homepage_url: 'https://claude.ai', status: 'active',
      scopes: ['trips:read'], kind: 'mcp_oauth', trip_range: { kind: 'all' },
    });

    const del = await api.request('DELETE', `/api/account/connected-apps/${encodeURIComponent(CLAUDE_CODE_CIMD)}`, { bearer: session });
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({ ok: true, revoked_client_id: CLAUDE_CODE_CIMD });
    expect((await api.fetch(mcpInit(t.access_token))).status).toBe(401);
    expect((await tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh_token })).status).toBe(400);
  });

  it('RFC 7009 revoke：CIMD client 撤銷自己的 refresh token → 該 grant 的 access token 一併失效', async () => {
    const t = await tokensFor();
    const res = await api.request('POST', '/api/oauth/revoke', { form: { client_id: CLAUDE_CODE_CIMD, token: t.refresh_token, token_type_hint: 'refresh_token' } });
    expect(res.status).toBe(200);
    expect((await api.fetch(mcpInit(t.access_token))).status).toBe(401);
  });

  it('MCP 授權不出現在「登入裝置」列表', async () => {
    await tokensFor();
    const res = await api.get('/api/account/sessions', { bearer: session });
    const body = await res.json() as { sessions: Array<{ client_id: string }> };
    expect(body.sessions.map((x) => x.client_id)).not.toContain(CLAUDE_CODE_CIMD);
  });
});

describe('403 insufficient_scope（step-up）', () => {
  /** 直接造一張缺 trips:read 的 MCP OAuth token（同意流程一定含 trips:read，造不出這種 token）。 */
  async function narrowToken(): Promise<string> {
    const token = `cimd-narrow-${crypto.randomUUID()}`;
    await db.prepare('INSERT INTO oauth_models (name, id, payload, expires_at) VALUES (?, ?, ?, ?)').bind(
      'AccessToken', tokenId(token),
      JSON.stringify({ client_id: CLAUDE_CODE_CIMD, user_id: userIdFor(OWNER), scopes: ['favorites:read'], grantId: `g-${token}`, aud: MCP_URL, trip_range: { kind: 'all' } }),
      Date.now() + 3600_000,
    ).run();
    return token;
  }

  const callTool = (token: string, headers: Record<string, string>) => api.fetch(new Request(MCP_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}`, ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'listMyTrips', arguments: {} } }),
  }));

  const EXPECTED = 'Bearer error="insufficient_scope", resource_metadata="https://test.com/.well-known/oauth-protected-resource/mcp", scope="trips:read"';

  it('MCP OAuth token 缺工具需要的範圍 → 403，WWW-Authenticate 帶 resource_metadata 與需要的 scope', async () => {
    const res = await callTool(await narrowToken(), { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/call', 'Mcp-Name': 'listMyTrips' });
    expect(res.status).toBe(403);
    expect(res.headers.get('WWW-Authenticate')).toBe(EXPECTED);
  });

  it('沒帶 Mcp-Method header 的舊版 client：從 body 判斷工具，一樣 403', async () => {
    const res = await callTool(await narrowToken(), {});
    expect(res.status).toBe(403);
    expect(res.headers.get('WWW-Authenticate')).toBe(EXPECTED);
  });

  it('存取權杖缺範圍（不能 step-up，使用者要自己重建）→ 不發 403 challenge，改由工具回錯誤', async () => {
    const created = await api.request('POST', '/api/account/access-tokens', { bearer: session, json: { name: 'step-up 測試', scopes: ['trips:read'], expiresInDays: 1 } });
    expect(created.status).toBe(201);
    const { token } = await created.json() as { token: string };
    const res = await api.fetch(new Request(MCP_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'deleteTrip', arguments: { tripId: TRIP_MINE } } }),
    }));
    expect(res.status).toBe(200);
    expect(res.headers.get('WWW-Authenticate')).toBeNull();
    const text = await res.text();
    expect(text).toContain('"isError":true');
    expect(await db.prepare('SELECT id FROM trips WHERE id = ?').bind(TRIP_MINE).first()).not.toBeNull();
  });

  it('範圍足夠時照常執行', async () => {
    const { access_token } = await tokensFor();
    const res = await callTool(access_token, {});
    expect(res.status).toBe(200);
  });
});

describe('同意頁勾選存取範圍與行程範圍（#116）', () => {
  const TRIP_MINE_2 = 'cimd-trip-mine-2';
  beforeAll(async () => {
    await seedTrip(db, { id: TRIP_MINE_2, owner: OWNER, published: 0 });
  });

  /** 打開授權網址、拿到 request_id（不批准）。 */
  async function openRequest(params: Record<string, string | undefined> = {}): Promise<{ id: string; verifier: string }> {
    const { verifier, challenge } = await pkcePair();
    const res = await api.fetch(new Request(authorizeUrl({ code_challenge: challenge, ...params })));
    expect(res.status).toBe(302);
    return { id: new URL(res.headers.get('Location')!).searchParams.get('request_id')!, verifier };
  }

  const approveWith = (id: string, json?: unknown) =>
    api.request('POST', `/api/oauth/authorize/requests/${id}/approve`, { bearer: session, ...(json === undefined ? {} : { json }) });

  async function exchange(approve: Response, verifier: string): Promise<{ access_token: string; refresh_token: string; scope: string }> {
    expect(approve.status).toBe(200);
    const code = new URL(((await approve.json()) as { redirect_to: string }).redirect_to).searchParams.get('code')!;
    const res = await tokenRequest({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: CALLBACK, resource: MCP_URL });
    expect(res.status).toBe(200);
    return res.json() as never;
  }

  async function listMyTrips(token: string): Promise<string[]> {
    const res = await api.fetch(new Request(MCP_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'listMyTrips', arguments: {} } }),
    }));
    expect(res.status).toBe(200);
    const text = await res.text();
    const json = JSON.parse(text.includes('data:') ? text.split('\n').find((l) => l.startsWith('data:'))!.slice(5) : text) as {
      result: { structuredContent: { trips: Array<{ tripId: string }> } };
    };
    return json.result.structuredContent.trips.map((t) => t.tripId).sort();
  }

  it('批准時帶勾選的範圍與指定行程 → token 只帶這些範圍，只看得到指定的行程', async () => {
    const { id, verifier } = await openRequest({ scope: 'trips:read trips:write favorites:read offline_access' });
    const t = await exchange(await approveWith(id, { scopes: ['trips:read', 'trips:write'], trip_range: { kind: 'selected', tripIds: [TRIP_MINE_2] } }), verifier);
    expect(t.scope).toBe('trips:read trips:write');
    expect(await listMyTrips(t.access_token)).toEqual([TRIP_MINE_2]);
  });

  it('勾了 client 沒申請的範圍 → 400，授權請求不被消耗（改了再送可成功）', async () => {
    const { id, verifier } = await openRequest({ scope: 'trips:read offline_access' });
    const bad = await approveWith(id, { scopes: ['trips:read', 'trips:write'] });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: { code: string } }).error.code).toBe('DATA_VALIDATION');
    const t = await exchange(await approveWith(id, { scopes: ['trips:read'] }), verifier);
    expect(t.scope).toBe('trips:read');
  });

  it('沒勾 trips:read → 400；scopes 空陣列、不認得的範圍、offline_access → 400', async () => {
    const { id } = await openRequest({ scope: 'trips:read trips:write offline_access' });
    for (const scopes of [['trips:write'], [], ['admin'], ['trips:read', 'offline_access']]) {
      const res = await approveWith(id, { scopes });
      expect(res.status, JSON.stringify(scopes)).toBe(400);
    }
  });

  it('指定行程不是自己所屬的行程 → 400；tripIds 空陣列 → 400', async () => {
    const { id } = await openRequest();
    expect((await approveWith(id, { scopes: ['trips:read'], trip_range: { kind: 'selected', tripIds: [TRIP_MINE, TRIP_OTHER] } })).status).toBe(400);
    expect((await approveWith(id, { trip_range: { kind: 'selected', tripIds: [] } })).status).toBe(400);
    expect((await approveWith(id, { trip_range: { kind: 'some' } })).status).toBe(400);
  });

  it('沒帶 body（舊版 web）→ 只核發 trips:read、行程範圍全部', async () => {
    const { id, verifier } = await openRequest({ scope: 'trips:read trips:write offline_access' });
    const t = await exchange(await approveWith(id), verifier);
    expect(t.scope).toBe('trips:read');
    expect(await listMyTrips(t.access_token)).toEqual([TRIP_MINE, TRIP_MINE_2].sort());
  });

  it('只帶 trip_range → 範圍只有 trips:read；只帶 scopes → 行程範圍全部', async () => {
    const a = await openRequest({ scope: 'trips:read trips:write offline_access' });
    const ta = await exchange(await approveWith(a.id, { trip_range: { kind: 'selected', tripIds: [TRIP_MINE] } }), a.verifier);
    expect(ta.scope).toBe('trips:read');
    expect(await listMyTrips(ta.access_token)).toEqual([TRIP_MINE]);
    const b = await openRequest({ scope: 'trips:read trips:write offline_access' });
    const tb = await exchange(await approveWith(b.id, { scopes: ['trips:write', 'trips:read'] }), b.verifier);
    expect(tb.scope).toBe('trips:read trips:write');
    expect(await listMyTrips(tb.access_token)).toEqual([TRIP_MINE, TRIP_MINE_2].sort());
  });

  it('refresh 後仍只帶勾選的範圍與行程範圍；「已連結的應用」顯示勾選結果', async () => {
    const { id, verifier } = await openRequest({ scope: 'trips:read favorites:read offline_access' });
    const t = await exchange(await approveWith(id, { scopes: ['trips:read', 'favorites:read'], trip_range: { kind: 'selected', tripIds: [TRIP_MINE_2] } }), verifier);
    const r = await tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh_token, resource: MCP_URL });
    expect(r.status).toBe(200);
    const t2 = await r.json() as { access_token: string; scope: string };
    expect(t2.scope).toBe('trips:read favorites:read');
    expect(await listMyTrips(t2.access_token)).toEqual([TRIP_MINE_2]);
    const list = await (await api.get('/api/account/connected-apps', { bearer: session })).json() as { apps: Array<Record<string, unknown>> };
    expect(list.apps.find((a) => a.client_id === CLAUDE_CODE_CIMD)).toMatchObject({
      scopes: ['trips:read', 'favorites:read'], trip_range: { kind: 'selected', tripIds: [TRIP_MINE_2] },
    });
  });

  it('預先註冊的 client 帶 scopes／trip_range → 400；帶空物件照常（與沒帶相同）', async () => {
    await db.prepare(`INSERT OR IGNORE INTO client_apps (client_id, client_type, app_name, redirect_uris, allowed_scopes, status)
      VALUES ('cimd-reg-partner', 'public', 'Partner', ?, ?, 'active')`).bind(JSON.stringify(['https://partner.example/cb']), JSON.stringify(['openid'])).run();
    const reg = (async () => {
      const { challenge } = await pkcePair();
      const res = await api.fetch(new Request(authorizeUrl({ client_id: 'cimd-reg-partner', redirect_uri: 'https://partner.example/cb', scope: 'openid', code_challenge: challenge, resource: undefined })));
      return new URL(res.headers.get('Location')!).searchParams.get('request_id')!;
    });
    const id = await reg();
    expect((await approveWith(id, { scopes: ['trips:read'] })).status).toBe(400);
    expect((await approveWith(id, {})).status).toBe(200);
  });

  it('GET requests/:id 的 scopes＝預設勾選（client 申請的存取範圍，加上必勾的 trips:read）', async () => {
    const get = async (scope: string) => {
      const { id } = await openRequest({ scope });
      return (await (await api.get(`/api/oauth/authorize/requests/${id}`, { bearer: session })).json() as { scopes: string[]; mcp: { requested_scopes: string[] } });
    };
    const a = await get('favorites:read trips:write trips:read offline_access');
    expect(a.scopes).toEqual(['trips:read', 'trips:write', 'favorites:read']);
    expect(a.mcp.requested_scopes).toEqual(['favorites:read', 'trips:write', 'trips:read']);
    const b = await get('trips:delete offline_access');
    expect(b.scopes).toEqual(['trips:read', 'trips:delete']);
  });

  it('已同意過 trips:read 後 step-up 申請 trips:write → 仍需同意（needs_consent），批准勾選後 token 含 trips:write', async () => {
    const first = await openRequest({ scope: 'trips:read offline_access' });
    await exchange(await approveWith(first.id, { scopes: ['trips:read'] }), first.verifier);

    const again = await openRequest({ scope: 'trips:write' });
    const info = await (await api.get(`/api/oauth/authorize/requests/${again.id}`, { bearer: session })).json() as { scopes: string[]; needs_consent: boolean };
    expect(info.needs_consent).toBe(true);
    expect(info.scopes).toEqual(['trips:read', 'trips:write']);
    const t = await exchange(await approveWith(again.id, { scopes: info.scopes }), again.verifier);
    expect(t.scope).toBe('trips:read trips:write');
  });

  it('MCP client 同意過相同範圍仍一律 needs_consent（每次都走同意頁）', async () => {
    const first = await openRequest({ scope: 'trips:read offline_access' });
    await exchange(await approveWith(first.id, { scopes: ['trips:read'] }), first.verifier);
    const again = await openRequest({ scope: 'trips:read offline_access' });
    const info = await (await api.get(`/api/oauth/authorize/requests/${again.id}`, { bearer: session })).json() as { needs_consent: boolean };
    expect(info.needs_consent).toBe(true);
  });

  it('step-up：只有 trips:read 的 token 呼叫 deleteTrip → 403 insufficient_scope；帶該範圍重新授權、照預設勾選批准後可執行', async () => {
    const { id, verifier } = await openRequest();
    const t = await exchange(await approveWith(id, { scopes: ['trips:read'] }), verifier);
    const del = (token: string) => api.fetch(new Request(MCP_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'deleteTrip', arguments: { tripId: 'cimd-trip-nonexistent' } } }),
    }));
    const res = await del(t.access_token);
    expect(res.status).toBe(403);
    expect(res.headers.get('WWW-Authenticate')).toContain('scope="trips:delete"');

    const again = await openRequest({ scope: 'trips:delete' });
    const info = await (await api.get(`/api/oauth/authorize/requests/${again.id}`, { bearer: session })).json() as { scopes: string[] };
    const t2 = await exchange(await approveWith(again.id, { scopes: info.scopes }), again.verifier);
    expect(t2.scope).toBe('trips:read trips:delete');
    const res2 = await del(t2.access_token);
    expect(res2.status).toBe(200);
    expect(res2.headers.get('WWW-Authenticate')).toBeNull();
  });
});
