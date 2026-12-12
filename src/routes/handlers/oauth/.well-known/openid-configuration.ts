/**
 * GET /api/oauth/.well-known/openid-configuration — OpenID Connect Discovery
 * (V2-P1 hand-written，per https://openid.net/specs/openid-connect-discovery-1_0.html#ProviderMetadata)
 *
 * 為何 hand-written 而不用 oidc-provider 動態生成：
 *   - oidc-provider Koa app 的 callback handler 需要 Node HTTP req/res，CF Workers
 *     是 Fetch API → 需要 Koa↔Fetch bridge (~100 行 work)，留 V2-P2
 *   - Discovery doc 是 spec-defined 靜態結構，hand-write 對齊 spec 即可
 *   - Risk：authorize/token endpoint 真實上線時要 cross-check 此 doc 跟實作的
 *     scope/grant_types/response_types 是否同步（test 部分驗）
 *
 * V2-P2 計畫：用 oidc-provider runtime metadata 取代 hand-written，避免 drift。
 *
 * 上面那條 Risk 說中了，但漏了最關鍵的一項：**issuer 自己**。v2.55.84 以前這裡
 * 宣告 `<origin>/api/oauth`、`_id_token.ts` 卻簽 `<origin>`，任何照 OIDC Core
 * 3.1.3.7 #2 驗 `iss` 的 client 都會把合法 token 判為無效。之所以沒人踩到，是
 * 因為 JWKS 尚未上線（V2-P1 stub）、且唯一的 client（Flutter app）預設不啟用
 * OAuth。修法是把 issuer 收斂到 `getOidcIssuer()` 單一真相，兩邊共用；
 * `tests/api/oauth-id-token.test.ts` 直接比對兩者字串相等來守住。
 *
 * #112：內容收斂到 `buildAuthorizationServerMetadata()`，與 RFC 8414 的
 * `/.well-known/oauth-authorization-server/api/oauth` 共用同一份，欄位說明見該檔。
 *
 * Issuer 由 `getOidcIssuer()` 產生（PUBLIC_ORIGIN 優先、fallback request origin），
 * 避免 hardcode prod URL —— local dev / preview / prod 都正確，且不信任
 * attacker-spoofable 的 Host header。
 */

import type { Env } from '../../../../env';
import { authorizationServerMetadataResponse } from '../../../../lib/oauth-server/authorization-server-metadata';

export const onRequestGet: PagesFunction<Env> = async (context) =>
  authorizationServerMetadataResponse(context.env, context.request);
