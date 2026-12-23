/**
 * GET /api/account/connected-apps
 *
 * V2-P5 — User-side list of granted OAuth client apps（mockup section 4
 * 「已連結的應用」）。配 client_apps registry + Consent payload。
 *
 * Auth: requireSessionUser
 *
 * Response: { apps: [{ client_id, app_name, app_logo_url?, app_description?,
 *                       homepage_url?, status, scopes[], granted_at, kind, trip_range? }] }
 *
 * MCP OAuth（CIMD client，#113）：client 不在 client_apps，名稱等取自 oauth_cimd_clients 快取（只讀、不連線；
 * 快取沒有時以網址主機當名稱），`kind: 'mcp_oauth'`、`status: 'active'`，另帶 `trip_range`。
 * 預先註冊的 client：`kind: 'oauth'`，沒有 trip_range。撤銷一律用 DELETE /api/account/connected-apps/:client_id
 * （CIMD 的 client_id 是網址，要 encodeURIComponent）。
 *
 * Note: 不顯示 access_tokens / refresh_tokens — 那是內部實作細節。User 看到
 * 的是「我同意了什麼 app 用我的帳號」。
 */
import { requireAccountUser } from '../../../lib/account-user';
import { rawJson } from '../../../lib/utils';
import type { Env } from '../../../env';
import { parseTripRange } from '../../../lib/mcp-oauth-token';

interface ConsentPayloadShape {
  user_id: string;
  client_id: string;
  scopes: string[];
  grantedAt: number;
  resource?: string;
  trip_range?: unknown;
}

interface ConnectedAppRow {
  consent_payload: string;
  consent_client_id: string;
  client_id: string | null;
  app_name: string | null;
  app_description: string | null;
  app_logo_url: string | null;
  homepage_url: string | null;
  status: string | null;
  cimd_name: string | null;
  cimd_uri: string | null;
  cimd_logo: string | null;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export const onRequestGet: PagesFunction<Env> = async (context) => {
  const session = await requireAccountUser(context);

  const result = await context.env.DB
    .prepare(
      `SELECT
         om.payload AS consent_payload,
         json_extract(om.payload, '$.client_id') AS consent_client_id,
         ca.client_id, ca.app_name, ca.app_description, ca.app_logo_url,
         ca.homepage_url, ca.status,
         cc.client_name AS cimd_name, cc.client_uri AS cimd_uri, cc.logo_uri AS cimd_logo
       FROM oauth_models om
       LEFT JOIN client_apps ca ON json_extract(om.payload, '$.client_id') = ca.client_id
       LEFT JOIN oauth_cimd_clients cc ON json_extract(om.payload, '$.client_id') = cc.client_id
       WHERE om.name = 'Consent'
         AND json_extract(om.payload, '$.user_id') = ?
         AND (om.expires_at > ? OR om.expires_at IS NULL)
         AND COALESCE(ca.first_party, 0) = 0
         AND (ca.status = 'active' OR (ca.client_id IS NULL AND json_extract(om.payload, '$.resource') IS NOT NULL))
       ORDER BY json_extract(om.payload, '$.grantedAt') DESC`,
    )
    .bind(session.uid, Date.now())
    .all<ConnectedAppRow>();

  const apps = (result.results ?? [])
    .map((row) => {
      let payload: ConsentPayloadShape;
      try {
        payload = JSON.parse(row.consent_payload) as ConsentPayloadShape;
      } catch {
        // Corrupt consent_payload — skip this row rather than 500 the whole list.
        return null;
      }
      if (row.client_id === null) {
        // MCP OAuth（CIMD client）
        return {
          client_id: row.consent_client_id,
          app_name: row.cimd_name ?? hostOf(row.consent_client_id),
          app_description: null,
          app_logo_url: row.cimd_logo,
          homepage_url: row.cimd_uri,
          status: 'active',
          scopes: payload.scopes,
          granted_at: payload.grantedAt,
          kind: 'mcp_oauth' as const,
          trip_range: parseTripRange(payload.trip_range),
        };
      }
      return {
        client_id: row.client_id,
        app_name: row.app_name!,
        app_description: row.app_description,
        app_logo_url: row.app_logo_url,
        homepage_url: row.homepage_url,
        status: row.status!,
        scopes: payload.scopes,
        granted_at: payload.grantedAt,
        kind: 'oauth' as const,
      };
    })
    .filter(Boolean);

  return rawJson({ apps });
};
