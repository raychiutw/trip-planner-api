/**
 * 公開 MCP 的 OAuth 探索（#112、ADR-0014）。
 *
 * 走 HTTP 邊界，並用官方 MCP client 的探索函式（MCP Inspector、Claude 等標準 client 走的同一套流程）：
 * 401 → `WWW-Authenticate` 的 `resource_metadata` → Protected Resource Metadata（RFC 9728）
 * → 授權伺服器探索文件（RFC 8414／OIDC Discovery）。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { discoverOAuthServerInfo, extractWWWAuthenticateParams } from '@modelcontextprotocol/client';
import { createTestDb, disposeMiniflare } from './setup';
import { mockEnv } from './helpers';
import { createApi, type Api } from './http';
import type { Env } from '../../src/env';

const ORIGIN = 'https://mcp-host.example';
const MCP_URL = `${ORIGIN}/mcp`;
const ISSUER = `${ORIGIN}/api/oauth`;

let db: D1Database;

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await disposeMiniflare();
});

const apiWith = (overrides: Partial<Env> = {}): Api => createApi({ env: mockEnv(db, { PUBLIC_ORIGIN: ORIGIN, ...overrides }) });

/** 官方 client 的 fetch：不論 host 一律打進程內的 app（請求的網址保留，讓 issuer 比對照實際網址做）。 */
const fetchVia = (api: Api) => (input: string | URL | Request, init?: RequestInit) => api.fetch(new Request(input, init));

function initRequest(headers: Record<string, string> = {}): Request {
  return new Request(MCP_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
  });
}

describe('401 → PRM → 授權伺服器（官方 client 探索流程）', () => {
  it('沒帶 token 的 401 指向 PRM，client 依此找到授權伺服器與其探索文件', async () => {
    const api = apiWith();
    const res = await api.fetch(initRequest());
    expect(res.status).toBe(401);

    const challenge = extractWWWAuthenticateParams(res);
    expect(challenge.resourceMetadataUrl?.href).toBe(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`);
    expect(challenge.scope).toBe('trips:read');

    const info = await discoverOAuthServerInfo(MCP_URL, { resourceMetadataUrl: challenge.resourceMetadataUrl, fetchFn: fetchVia(api) });
    expect(info.resourceMetadata?.resource).toBe(MCP_URL);
    expect(info.authorizationServerUrl).toBe(ISSUER);
    expect(info.authorizationServerMetadata?.issuer).toBe(ISSUER);
    expect(info.authorizationServerMetadata?.code_challenge_methods_supported).toEqual(['S256']);
  });
});

describe('授權伺服器探索文件（RFC 8414 與 OIDC Discovery）', () => {
  const RFC8414 = `${ORIGIN}/.well-known/oauth-authorization-server/api/oauth`;
  const OIDC = `${ORIGIN}/api/oauth/.well-known/openid-configuration`;
  const getDoc = async (api: Api, url: string) => {
    const res = await api.fetch(new Request(url));
    expect(res.status).toBe(200);
    return res.json() as Promise<Record<string, unknown>>;
  };

  it('RFC 8414 path insertion 網址回與 OIDC Discovery 相同的文件', async () => {
    const api = apiWith();
    const rfc8414 = await getDoc(api, RFC8414);
    expect(rfc8414.issuer).toBe(ISSUER);
    expect(rfc8414).toEqual(await getDoc(api, OIDC));
  });

  it('宣告存取範圍、實際支援的 grant 與 client 認證方式、RFC 9207 iss', async () => {
    const doc = await getDoc(apiWith(), RFC8414);
    expect(doc.scopes_supported).toEqual([
      'openid', 'profile', 'email', 'offline_access',
      'trips:read', 'trips:write', 'trips:delete', 'trips:manage', 'favorites:read', 'favorites:write',
    ]);
    expect(doc.grant_types_supported).toEqual(['authorization_code', 'refresh_token', 'client_credentials']);
    expect(doc.token_endpoint_auth_methods_supported).toContain('none');
    expect(doc.authorization_response_iss_parameter_supported).toBe(true);
    expect(doc.dpop_signing_alg_values_supported).toEqual(['ES256']);
    expect(doc).not.toHaveProperty('registration_endpoint'); // 不做 DCR
  });

  it('CIMD 旗標：未設 MCP_CIMD_ENABLED 不宣告；設為 true 才宣告（#113 完成前保持關閉）', async () => {
    expect(await getDoc(apiWith(), RFC8414)).not.toHaveProperty('client_id_metadata_document_supported');
    expect(await getDoc(apiWith({ MCP_CIMD_ENABLED: 'false' }), OIDC)).not.toHaveProperty('client_id_metadata_document_supported');
    const enabled = await getDoc(apiWith({ MCP_CIMD_ENABLED: 'true' }), RFC8414);
    expect(enabled.client_id_metadata_document_supported).toBe(true);
    expect(enabled.token_endpoint_auth_methods_supported).toContain('none');
  });
});

describe('Protected Resource Metadata（RFC 9728）', () => {
  it('resource 為依 PUBLIC_ORIGIN 組出的公開 MCP 網址，不信任 request Host', async () => {
    const res = await apiWith().fetch(new Request('https://evil-host.example/.well-known/oauth-protected-resource/mcp'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      resource: 'https://mcp-host.example/mcp',
      authorization_servers: ['https://mcp-host.example/api/oauth'],
      scopes_supported: ['trips:read'],
      bearer_methods_supported: ['header'],
      resource_name: 'Tripline',
    });
  });

  it('帶了無效 token 的 401 加上 error="invalid_token"', async () => {
    const res = await apiWith().fetch(initRequest({ Authorization: 'Bearer tripline_pat_nope' }));
    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toBe(
      'Bearer error="invalid_token", resource_metadata="https://mcp-host.example/.well-known/oauth-protected-resource/mcp", scope="trips:read"',
    );
  });
});

describe('瀏覽器端 client（MCP Inspector）讀得到探索文件', () => {
  const INSPECTOR = 'http://localhost:6274'; // 不在 ALLOWED_ORIGINS 白名單
  const DOCS = [
    `${ORIGIN}/.well-known/oauth-protected-resource/mcp`,
    `${ORIGIN}/.well-known/oauth-authorization-server/api/oauth`,
    `${ORIGIN}/api/oauth/.well-known/openid-configuration`,
  ];

  it.each(DOCS)('GET %s：任何 Origin 都回 200 與 Access-Control-Allow-Origin: *（公開文件、不帶憑證）', async (url) => {
    const res = await apiWith().fetch(new Request(url, { headers: { Origin: INSPECTOR } }));
    expect(res.status).toBe(200);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(res.headers.get('Access-Control-Allow-Credentials')).toBeNull();
  });

  it.each(DOCS)('preflight %s → 204', async (url) => {
    const res = await apiWith().fetch(new Request(url, {
      method: 'OPTIONS', headers: { Origin: INSPECTOR, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'mcp-protocol-version' },
    }));
    expect(res.status).toBe(204);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(res.headers.get('Access-Control-Allow-Methods')).toBe('GET, OPTIONS');
  });

  it('其他路徑維持白名單：不在白名單的 Origin 打 /mcp 仍 403', async () => {
    const res = await apiWith().fetch(initRequest({ Origin: INSPECTOR }));
    expect(res.status).toBe(403);
  });
});
