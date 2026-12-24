import type { OpenAPIHono } from '@hono/zod-openapi';
import type { AppEnv } from '../../env';
import { legacyRoute } from '../../legacy';
import { ApiError } from '../../schemas/common';
import * as S from '../../schemas/account';
import { onRequestGet as accountAccessTokensGet, onRequestPost as accountAccessTokensPost } from '../handlers/account/access-tokens';
import { onRequestDelete as accountAccessTokensIdDelete } from '../handlers/account/access-tokens/@id';
import { onRequestGet as accountConnectedAppsGet } from '../handlers/account/connected-apps';
import { onRequestDelete as accountConnectedAppsClientIdDelete } from '../handlers/account/connected-apps/@client_id';
import { onRequestGet as accountIndexGet, onRequestDelete as accountIndexDelete } from '../handlers/account/index';
import { onRequestGet as accountNotificationsGet, onRequestPatch as accountNotificationsPatch } from '../handlers/account/notifications';
import { onRequestPost as accountPasswordPost } from '../handlers/account/password';
import { onRequestPatch as accountProfilePatch } from '../handlers/account/profile';
import { onRequestGet as accountSessionsGet, onRequestDelete as accountSessionsDelete } from '../handlers/account/sessions';
import { onRequestDelete as accountSessionsSidDelete } from '../handlers/account/sessions/@sid';
import { onRequestGet as accountStatsGet } from '../handlers/account/stats';
import { onRequestPost as devAppsPost, onRequestGet as devAppsGet } from '../handlers/dev/apps';
import { onRequestGet as devAppsClientIdGet, onRequestPatch as devAppsClientIdPatch, onRequestDelete as devAppsClientIdDelete } from '../handlers/dev/apps/@client_id';
import { onRequestGet as permissionsGet, onRequestPost as permissionsPost } from '../handlers/permissions';
import { onRequestDelete as permissionsIdDelete, onRequestPatch as permissionsIdPatch } from '../handlers/permissions/@id';
import { onRequestGet as invitationsGet } from '../handlers/invitations';
import { onRequestPost as invitationsAcceptPost } from '../handlers/invitations/accept';
import { onRequestPost as invitationsRevokePost } from '../handlers/invitations/revoke';

/**
 * 帳號／權限／邀請／開發者應用程式。
 * 除 GET /api/invitations 外一律 required。GET /api/invitations 的 `?token=` 分支舊入口是公開的
 * （InvitePage 給未登入者預覽），`?tripId=` 分支由 handler 內 requireAuth 把關，所以用 optional。
 */
const err = (description: string) => ({ description, schema: ApiError });
const E401 = err('未登入、token 無效或已過期（code: AUTH_REQUIRED）');
/** requireAccountUser 的 403：第三方（非第一方）client 的 token。 */
const E403_ACCOUNT = err('token 屬於非第一方的 client（code: PERM_DENIED）');
/** ensureCanManageTripPerms 的 403／404（permissions／invitations 共用）。 */
const E403_OWNER = err('不是該行程的擁有者（PERM_ADMIN_ONLY；service token 也是此碼；訊息文字提到「管理者」但全域 admin 已移除）');
const E404_TRIP = err('找不到該行程（DATA_NOT_FOUND）');
const E400 = (what: string) => err(`${what}（code: DATA_VALIDATION）`);
const E400_SESSION_REVOKE = E400('password 不是字串，或 body 不是合法的 JSON 物件；沒有撤銷任何連線');
const E403_SESSION_REVOKE = err('密碼錯誤或空字串（SESSION_REVOKE_PASSWORD_INVALID，刻意不用 401，避免 client 當成登入過期）；帶了密碼但帳號沒有設定密碼（SESSION_REVOKE_NO_PASSWORD）；或非第一方 client（PERM_DENIED）。都沒有撤銷任何連線');
const E429_SESSION_REVOKE = err('密碼輸錯過多被暫時鎖定，Retry-After 為等待秒數；兩個撤銷端點共用計次，與變更密碼分開（SESSION_REVOKE_RATE_LIMITED）');

/**
 * 帳號／權限／邀請／開發者應用程式。
 * 除 GET /api/invitations 外一律 required。GET /api/invitations 的 `?token=` 分支舊入口是公開的
 * （InvitePage 給未登入者預覽），`?tripId=` 分支由 handler 內 requireAuth 把關，所以用 optional。
 *
 * 帳號類端點（account／dev apps／invitations accept）用 requireAccountUser：只收第一方 client 簽發的
 * user-bound token，所以都可能回 403 PERM_DENIED。
 */
export function registerAccountRoutes(app: OpenAPIHono<AppEnv>): void {
  // 存取權杖（ADR-0014）：只收第一方 session；存取權杖本身打 /api/* 一律 401，所以不能管理存取權杖
  legacyRoute(app, {
    method: 'get', path: '/api/account/access-tokens', auth: 'required', handler: accountAccessTokensGet, summary: '存取權杖列表',
    docs: { responses: { 200: { description: '有效（未撤銷、未過期）的存取權杖，新到舊；不含明文與雜湊', schema: S.Account_AccessTokenList }, 401: E401, 403: E403_ACCOUNT } },
  });
  legacyRoute(app, {
    method: 'post', path: '/api/account/access-tokens', auth: 'required', handler: accountAccessTokensPost, summary: '建立存取權杖',
    docs: { body: S.Account_AccessTokenCreateBody, responses: {
      201: { description: '已建立；明文 token 只在這裡出現一次', schema: S.Account_AccessTokenCreated },
      400: E400('name 長度、scopes、tripRange（指定行程必須是自己目前所屬的行程）或 expiresInDays 沒帶或不符規則（1–90），或 body 不是合法 JSON'),
      401: E401, 403: E403_ACCOUNT,
      409: err('有效的存取權杖已達上限 10 張（code: ACCESS_TOKEN_LIMIT_REACHED）'),
    } },
  });
  legacyRoute(app, {
    method: 'delete', path: '/api/account/access-tokens/:id', auth: 'required', handler: accountAccessTokensIdDelete, summary: '撤銷存取權杖',
    docs: { responses: {
      200: { description: '已撤銷，立即生效', schema: S.Account_AccessTokenRevoked },
      401: E401, 403: E403_ACCOUNT,
      404: err('不存在、不是自己的或已撤銷，一律同一個回應（code: ACCESS_TOKEN_NOT_FOUND）'),
    } },
  });
  legacyRoute(app, {
    method: 'get', path: '/api/account/connected-apps', auth: 'required', handler: accountConnectedAppsGet, summary: '已連線的應用程式',
    docs: { responses: { 200: { description: '使用者授權過、且目前為 active 的應用程式（snake_case）；已停用（suspended）或待審核的 client 不列出，其既有授權仍可用 DELETE 撤銷；Tripline 自家 client（first_party）一律不列出', schema: S.Account_ConnectedAppsList }, 401: E401, 403: E403_ACCOUNT } },
  });
  legacyRoute(app, {
    method: 'delete', path: '/api/account/connected-apps/:client_id', auth: 'required', handler: accountConnectedAppsClientIdDelete, summary: '撤銷應用程式授權',
    docs: { responses: {
      200: { description: '授權與該 client 的 access／refresh token 已一併刪除', schema: S.Account_ConnectedAppRevoked },
      401: E401, 403: E403_ACCOUNT,
      404: err('使用者沒有授權過此 client，或此 client 是 Tripline 自家 client（first_party）（code: CONSENT_NOT_FOUND）'),
    } },
  });
  legacyRoute(app, {
    method: 'get', path: '/api/account', auth: 'required', handler: accountIndexGet, summary: '帳號刪除預覽',
    docs: { responses: { 200: { description: '刪除前的影響預覽（確認對話框用；reauthProvider／reauthenticated 為已棄用的相容欄位，恆為 null／false）', schema: S.Account_DeletePreview }, 401: E401, 403: E403_ACCOUNT } },
  });
  legacyRoute(app, {
    method: 'delete', path: '/api/account', auth: 'required', handler: accountIndexDelete, summary: '刪除帳號（不可逆）',
    docs: {
      body: S.Account_DeleteBody,
      responses: {
        200: { description: '帳號與所擁有的行程（含共編者的）已抹除；所有 token／授權一併清除', schema: S.Account_DeleteResult },
        400: err('有密碼的帳號沒給 password（code: ACCOUNT_DELETE_CONFIRM_REQUIRED）'),
        401: err('未登入（AUTH_REQUIRED），或密碼錯誤且資料未動（ACCOUNT_DELETE_PASSWORD_INVALID）'),
        403: err('token 屬於非第一方 client（PERM_DENIED）；或帳號沒有密碼、沒有可用的重新驗證方式（ACCOUNT_DELETE_REAUTH_REQUIRED，fail-closed，資料未動）'),
      },
    },
  });
  legacyRoute(app, {
    method: 'get', path: '/api/account/notifications', auth: 'required', handler: accountNotificationsGet, summary: '通知偏好',
    docs: { responses: { 200: { description: '目前偏好；未儲存過則全部 true、updatedAt 為 null', schema: S.Account_NotificationPreferencesResponse }, 401: E401, 403: E403_ACCOUNT } },
  });
  legacyRoute(app, {
    method: 'patch', path: '/api/account/notifications', auth: 'required', handler: accountNotificationsPatch, summary: '更新通知偏好',
    docs: { body: S.Account_NotificationPatchBody, responses: {
      200: { description: '更新後的完整偏好', schema: S.Account_NotificationPreferencesResponse },
      400: E400('body 不是 JSON object、含未知欄位、值不是 boolean，或一個欄位都沒帶'),
      401: E401, 403: E403_ACCOUNT,
    } },
  });
  legacyRoute(app, {
    method: 'patch', path: '/api/account/profile', auth: 'required', handler: accountProfilePatch, summary: '更新個人資料',
    docs: { body: S.Account_ProfilePatchBody, responses: {
      200: { description: '更新後的使用者資料（與 userinfo 同形狀）', schema: S.Account_Profile },
      400: E400('displayName 型別錯誤、超過 50 字，或沒有可更新的欄位'),
      401: E401,
    } },
  });
  legacyRoute(app, {
    method: 'post', path: '/api/account/password', auth: 'required', handler: accountPasswordPost, summary: '變更密碼（已登入）',
    docs: {
      body: S.Account_ChangePasswordBody,
      responses: {
        200: { description: '密碼已更新；其他裝置的登入已全部失效，目前這個登入保留；revoke_access_tokens 為 true 時所有存取權杖也已撤銷；已寄通知信（寄信失敗不影響結果）', schema: S.Account_Ok },
        400: err('新密碼少於 8 字元（CHANGE_PASSWORD_TOO_SHORT），或與目前密碼相同（CHANGE_PASSWORD_SAME），或 revoke_access_tokens 不是布林值（DATA_VALIDATION）'),
        401: E401,
        403: err('目前密碼不正確或沒帶（CHANGE_PASSWORD_CURRENT_INVALID，刻意不用 401，避免 client 當成登入過期）；或非第一方 client（PERM_DENIED）'),
        409: err('此帳號沒有 local 密碼（沒有設定密碼）（CHANGE_PASSWORD_NO_PASSWORD）'),
        429: err('目前密碼輸錯過多被暫時鎖定，Retry-After 為等待秒數（CHANGE_PASSWORD_RATE_LIMITED）'),
      },
    },
  });
  legacyRoute(app, {
    method: 'get', path: '/api/account/sessions', auth: 'required', handler: accountSessionsGet, summary: '有效連線（OAuth grant）',
    docs: { responses: { 200: { description: '以 OAuth grant 為單位的有效連線；sid 即 grantId，ip_hash_prefix 恆為 null', schema: S.Account_SessionsList }, 401: E401, 403: E403_ACCOUNT } },
  });
  legacyRoute(app, {
    method: 'delete', path: '/api/account/sessions', auth: 'required', handler: accountSessionsDelete, summary: '撤銷其他所有連線',
    docs: { body: S.Account_SessionRevokeBody, bodyRequired: false, responses: {
      200: { description: '已撤銷除目前這個以外的所有 grant（不含 MCP 連結的應用）', schema: S.Account_SessionsRevokedOthers },
      400: E400_SESSION_REVOKE, 401: E401, 403: E403_SESSION_REVOKE, 429: E429_SESSION_REVOKE,
    } },
  });
  legacyRoute(app, {
    method: 'delete', path: '/api/account/sessions/:sid', auth: 'required', handler: accountSessionsSidDelete, summary: '撤銷指定連線',
    docs: { body: S.Account_SessionRevokeBody, bodyRequired: false, responses: {
      200: { description: '該 grant 的 access／refresh token 已刪除（撤銷自己目前的連線也允許，等同登出）', schema: S.Account_SessionRevoked },
      400: E400_SESSION_REVOKE, 401: E401, 403: E403_SESSION_REVOKE,
      404: err('grantId 不存在、已撤銷或不屬於自己；一律同一個回應，不洩漏存在與否；有帶密碼時先核對密碼，通過才會回這個（code: SESSION_NOT_FOUND）'),
      429: E429_SESSION_REVOKE,
    } },
  });
  legacyRoute(app, {
    method: 'get', path: '/api/account/stats', auth: 'required', handler: accountStatsGet, summary: '帳號統計',
    docs: { responses: { 200: { description: '行程數、總天數、共編者人數（service token 沒有 user，三項皆 0）', schema: S.Account_Stats }, 401: E401 } },
  });
  legacyRoute(app, {
    method: 'post', path: '/api/dev/apps', auth: 'required', handler: devAppsPost, summary: '註冊開發者應用程式',
    docs: { body: S.Account_DevAppCreateBody, responses: {
      201: { description: '已建立，狀態為 pending_review；client_secret 只在這裡出現一次', schema: S.Account_DevAppCreated },
      400: E400('名稱長度、client_type、redirect_uris、scope 白名單、homepage_url 或描述長度不符規則'),
      401: E401, 403: E403_ACCOUNT,
    } },
  });
  legacyRoute(app, {
    method: 'get', path: '/api/dev/apps', auth: 'required', handler: devAppsGet, summary: '我的開發者應用程式',
    docs: { responses: { 200: { description: '自己擁有的應用程式（不含 secret hash；不含 app_logo_url），新到舊', schema: S.Account_DevAppList }, 401: E401, 403: E403_ACCOUNT } },
  });
  legacyRoute(app, {
    method: 'get', path: '/api/dev/apps/:client_id', auth: 'required', handler: devAppsClientIdGet, summary: '開發者應用程式明細',
    docs: { responses: { 200: { description: '應用程式明細', schema: S.Account_DevApp }, 401: E401, 403: E403_ACCOUNT, 404: err('不存在或不是自己的（兩者無法區分）（code: APP_NOT_FOUND）') } },
  });
  legacyRoute(app, {
    method: 'patch', path: '/api/dev/apps/:client_id', auth: 'required', handler: devAppsClientIdPatch, summary: '更新開發者應用程式',
    docs: { body: S.Account_DevAppPatchBody, responses: {
      200: { description: '更新後的明細', schema: S.Account_DevApp },
      400: E400('欄位不符規則（同 POST），或一個可更新欄位都沒帶'),
      401: E401, 403: E403_ACCOUNT,
      404: err('不存在或不是自己的（code: APP_NOT_FOUND）'),
    } },
  });
  legacyRoute(app, {
    method: 'delete', path: '/api/dev/apps/:client_id', auth: 'required', handler: devAppsClientIdDelete, summary: '停用開發者應用程式',
    docs: { responses: { 200: { description: '軟刪除（status 改為 suspended）', schema: S.Account_DevAppSuspended }, 401: E401, 403: E403_ACCOUNT, 404: err('不存在或不是自己的（code: APP_NOT_FOUND）') } },
  });
  legacyRoute(app, {
    method: 'get', path: '/api/permissions', auth: 'required', handler: permissionsGet, summary: '行程成員權限',
    docs: { query: S.Account_PermissionsQuery, responses: {
      200: { description: '該行程所有成員（直接是陣列，camelCase）', schema: S.Account_PermissionList },
      400: E400('缺少 tripId'),
      401: E401, 403: E403_OWNER, 404: E404_TRIP,
    } },
  });
  legacyRoute(app, {
    method: 'post', path: '/api/permissions', auth: 'required', handler: permissionsPost, summary: '邀請成員',
    docs: { body: S.Account_PermissionCreateBody, responses: {
      201: { description: 'status 恆為 invitation_sent（不洩漏 email 是否已註冊）；已註冊且已驗證者直接加入並回 id，其餘建立邀請並回 expiresAt。寄信失敗不影響結果', schema: S.Account_PermissionCreated },
      400: E400('缺 email／tripId、role 不是 member／viewer，或 email 格式不正確'),
      401: E401, 403: E403_OWNER, 404: E404_TRIP,
      409: err('此 email 已有此行程的權限，或已有 pending 邀請（code: DATA_CONFLICT）'),
      429: err('單一帳號寄邀請超過頻率上限（code: SYS_RATE_LIMIT，帶 Retry-After）'),
      500: err('伺服器沒有設定 SESSION_SECRET，無法簽發邀請 token（code: SYS_INTERNAL；5xx 不帶 detail）'),
    } },
  });
  legacyRoute(app, {
    method: 'delete', path: '/api/permissions/:id', auth: 'required', handler: permissionsIdDelete, summary: '移除成員',
    docs: { responses: {
      200: { description: '已移除', schema: S.Account_Ok },
      401: E401,
      403: err('呼叫者是該行程擁有者，但目標是擁有者列（PERM_DENIED，不可移除擁有者）'),
      404: err('找不到該權限記錄，**或呼叫者沒有該行程的管理權**（非成員、一般成員、別的行程的擁有者），一律同一個 404（DATA_NOT_FOUND），刻意不洩漏 id 是否存在、是不是擁有者列'),
    } },
  });
  legacyRoute(app, {
    method: 'patch', path: '/api/permissions/:id', auth: 'required', handler: permissionsIdPatch, summary: '變更成員角色',
    docs: { body: S.Account_PermissionPatchBody, responses: {
      200: { description: '角色沒變回 { ok, unchanged: true }，有變回 { ok, role }', schema: S.Account_PermissionUpdated },
      400: E400('role 不是 member／viewer'),
      401: E401,
      403: err('呼叫者是該行程擁有者，但目標是擁有者列（PERM_DENIED，不可改擁有者的角色）'),
      404: err('找不到該權限記錄，**或呼叫者沒有該行程的管理權**（非成員、一般成員、別的行程的擁有者），一律同一個 404（DATA_NOT_FOUND），刻意不洩漏 id 是否存在、是不是擁有者列'),
    } },
  });
  legacyRoute(app, {
    method: 'get', path: '/api/invitations', auth: 'optional', handler: invitationsGet, summary: '邀請預覽／待處理邀請',
    docs: { query: S.Account_InvitationsQuery, responses: {
      200: { description: '?tripId= → { items }（pending 邀請列表）；?token= → 邀請預覽。兩者都帶時以 tripId 為準', schema: S.Account_InvitationsGetResponse },
      400: err('兩個參數都沒帶（code: INVITATION_TOKEN_MISSING）'),
      401: E401,
      403: err('?tripId= 分支：不是該行程擁有者（PERM_ADMIN_ONLY）'),
      404: err('?tripId= 分支：找不到該行程（code: DATA_NOT_FOUND）'),
      410: err('?token= 分支：token 無效（INVITATION_INVALID）、已過期（INVITATION_EXPIRED）或已被接受（INVITATION_ACCEPTED）；用 410 而不是 404，因為「已失效」是邀請的正常結局'),
      500: err('?token= 分支：伺服器沒有設定 SESSION_SECRET（code: SERVER_MISCONFIG）'),
    } },
  });
  legacyRoute(app, {
    method: 'post', path: '/api/invitations/accept', auth: 'required', handler: invitationsAcceptPost, summary: '接受邀請',
    docs: { body: S.Account_InvitationAcceptBody, responses: {
      200: { description: '已加入行程', schema: S.Account_InvitationAccepted },
      400: err('缺少 token（code: INVITATION_TOKEN_MISSING）'),
      401: E401,
      403: err('邀請不屬於目前登入的 email（INVITATION_EMAIL_MISMATCH），或 token 屬於非第一方 client（PERM_DENIED）'),
      410: err('邀請無效（INVITATION_INVALID）、已過期（INVITATION_EXPIRED）或已被接受（INVITATION_ACCEPTED）'),
      500: err('伺服器沒有設定 SESSION_SECRET（code: SERVER_MISCONFIG）'),
    } },
  });
  legacyRoute(app, {
    method: 'post', path: '/api/invitations/revoke', auth: 'required', handler: invitationsRevokePost, summary: '撤銷邀請',
    docs: { body: S.Account_InvitationRevokeBody, responses: {
      200: { description: '已刪除 pending 邀請（已接受的邀請不能撤銷，要改走 DELETE /api/permissions/{id}）', schema: S.Account_InvitationRevoked },
      400: err('缺 tripId 或 email（code: INVITATION_REVOKE_VALIDATION）'),
      401: E401, 403: E403_OWNER,
      404: err('找不到行程（DATA_NOT_FOUND），或該 email 沒有 pending 邀請（INVITATION_NOT_FOUND）'),
    } },
  });
}
