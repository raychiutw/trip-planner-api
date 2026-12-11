/**
 * 帳號／開發者應用程式／行程成員權限／邀請 的 OpenAPI schema（OpenAPI 文件與契約測試共用同一份）。
 *
 * 命名風格在這組端點內並不一致，文件如實反映（不是筆誤）：
 * - 帳號 sessions／connected-apps／dev apps 走 OAuth 風格的 snake_case（handler 用 rawJson）。
 * - notifications／profile／stats／permissions／invitations 走 camelCase（handler 用 json 或自行 stringify）。
 */
import { z } from '@hono/zod-openapi';
import { ApiError } from './common';

// ───────── 共用 ─────────

/** `{ ok: true }` 之類的簡單確認。 */
export const Account_Ok = z.object({ ok: z.literal(true) }).openapi('Account_Ok');

// ───────── ai-authorization ─────────

export const Account_AiAuthorizationStatus = z.object({
  authorized: z.boolean().openapi({ description: '目前使用者是否已授權 Tripline AI（tp-request）代為編輯行程' }),
}).openapi('Account_AiAuthorizationStatus');

// ───────── ai-data-consent（AI 資料同意，ADR-0012） ─────────

export const Account_AiDataConsentText = z.object({
  version: z.string(),
  title: z.string(),
  intro: z.string(),
  sections: z.array(z.object({ heading: z.string(), items: z.array(z.string()) })),
  withdrawal: z.array(z.string()).openapi({ description: '撤回的如實說明（新請求立即拒絕、排隊中尚未開始的被終結、已開始的不保證能停、已送出的收不回來）' }),
}).openapi('Account_AiDataConsentText');

export const Account_AiDataConsentState = z.object({
  status: z.enum(['none', 'valid', 'stale', 'withdrawn']).openapi({ description: 'none＝從未同意；valid＝已接受目前版本；stale＝接受的是舊版；withdrawn＝已撤回' }),
  currentVersion: z.string().openapi({ example: 'ai-data-v1' }),
  acceptedVersion: z.string().nullable().openapi({ description: '已接受的版本（valid／stale）；none／withdrawn 為 null' }),
  acceptedAt: z.string().nullable().openapi({ description: '接受時間（UTC ISO 8601）；none／withdrawn 為 null' }),
  text: Account_AiDataConsentText.openapi({ description: '目前版本的說明文字（web 與 Flutter 只顯示這份）' }),
  enforced: z.boolean().openapi({ description: '一律為 true（旗標已移除，保留欄位給舊版 client 相容）' }),
}).openapi('Account_AiDataConsentState');

export const Account_AiDataConsentBody = z.object({
  version: z.string().openapi({ description: '使用者實際看到的同意版本；必須等於目前版本，否則 409 AI_CONSENT_VERSION_MISMATCH', example: 'ai-data-v1' }),
}).openapi('Account_AiDataConsentBody');

/** 同意閘門的 403／409：error 物件多帶 requiredVersion／status／currentVersion。 */
export const AiConsentGateError = z.union([
  z.object({
    error: z.object({
      code: z.literal('AI_CONSENT_REQUIRED'),
      message: z.string(),
      detail: z.string().optional(),
      requiredVersion: z.string(),
      status: z.enum(['none', 'valid', 'stale', 'withdrawn']).openapi({ description: '送出者自己目前的同意狀態' }),
    }),
  }),
  z.object({
    error: z.object({
      code: z.literal('AI_CONSENT_OWNER_REQUIRED'),
      message: z.string(),
      detail: z.string().optional(),
      requiredVersion: z.string(),
    }),
  }).openapi({ description: '不帶 status：旅伴只需知道缺的是行程擁有者，不揭露 owner 的同意狀態' }),
]).openapi('AiConsentGateError');

export const AiConsentNotReadyError = z.object({
  error: z.object({
    code: z.literal('AI_CONSENT_NOT_READY'),
    message: z.string(),
    detail: z.string().optional(),
    currentVersion: z.string(),
  }),
}).openapi('AiConsentNotReadyError');

export const AiConsentVersionMismatchError = z.object({
  error: z.object({
    code: z.literal('AI_CONSENT_VERSION_MISMATCH'),
    message: z.string(),
    detail: z.string().optional(),
    currentVersion: z.string(),
  }),
}).openapi('AiConsentVersionMismatchError');

// ───────── connected-apps ─────────

export const Account_ConnectedApp = z.object({
  client_id: z.string(),
  app_name: z.string(),
  app_description: z.string().nullable(),
  app_logo_url: z.string().nullable(),
  homepage_url: z.string().nullable(),
  status: z.string().openapi({ description: 'client_apps.status，例如 active／pending_review／suspended' }),
  scopes: z.array(z.string()),
  granted_at: z.number().openapi({ description: '授權時間（epoch 毫秒）' }),
  kind: z.enum(['oauth', 'mcp_oauth']).openapi({ description: 'oauth＝預先註冊的 client；mcp_oauth＝以 CIMD 註冊、只能用在公開 MCP 的 client（client_id 是網址，撤銷時要 encodeURIComponent）' }),
  trip_range: z.union([
    z.object({ kind: z.literal('all') }),
    z.object({ kind: z.literal('selected'), tripIds: z.array(z.string()) }),
  ]).optional().openapi({ description: '行程範圍（只有 mcp_oauth 有）' }),
}).openapi('Account_ConnectedApp');

export const Account_ConnectedAppsList = z.object({ apps: z.array(Account_ConnectedApp) }).openapi('Account_ConnectedAppsList');

export const Account_ConnectedAppRevoked = z.object({
  ok: z.literal(true),
  revoked_client_id: z.string(),
}).openapi('Account_ConnectedAppRevoked');

// ───────── 帳號刪除 ─────────

export const Account_ChangePasswordBody = z.object({
  current_password: z.string().optional().openapi({ description: '目前密碼；沒帶或錯誤一律 CHANGE_PASSWORD_CURRENT_INVALID' }),
  new_password: z.string().openapi({ description: '新密碼，至少 8 字元，不可與目前密碼相同' }),
  revoke_access_tokens: z.boolean().optional().openapi({ description: 'true＝同時撤銷這個帳號所有的存取權杖（第三方工具會立即無法連線）；沒帶或 false＝不撤銷。不是布林值 → 400 DATA_VALIDATION。每張被撤銷的權杖記入 auth_audit_log（access_token_revoke）' }),
}).openapi('Account_ChangePasswordBody');

export const Account_DeletePreview = z.object({
  hasPassword: z.boolean().openapi({ description: '有 local 密碼身分 → 刪除時必須帶 password 確認；沒有密碼的帳號目前沒有可用的重新驗證方式，無法刪除（fail-closed）' }),
  reauthProvider: z.null().openapi({ description: '已棄用的相容欄位（Google 重新驗證已移除），恆為 null；舊 client 仍會讀它' }),
  reauthenticated: z.literal(false).openapi({ description: '已棄用的相容欄位（Google 重新驗證已移除），恆為 false；舊 client 仍會讀它' }),
  tripsOwned: z.number().int(),
  collaboratorsAffected: z.number().int().openapi({ description: '這些行程上「不是自己」的 distinct 共編者人數' }),
}).openapi('Account_DeletePreview');

export const Account_DeleteBody = z.object({
  password: z.string().optional().openapi({ description: '帳號有 local 密碼身分時必填（沒有密碼的帳號無法刪除，回 403 ACCOUNT_DELETE_REAUTH_REQUIRED）' }),
}).openapi('Account_DeleteBody');

export const Account_DeleteResult = z.object({
  ok: z.literal(true),
  tripsDeleted: z.number().int(),
  auditRowsAnonymized: z.number().int(),
  // key 是被清除的資料表名稱（含 'audit_log(anonymized)' 這種帶註記的名稱），集合隨 schema 演進，沒有固定欄位。
  tablesCleared: z.record(z.string(), z.number().int()),
}).openapi('Account_DeleteResult');

// ───────── notifications ─────────

export const Account_NotificationPreferences = z.object({
  tripUpdates: z.boolean(),
  invitations: z.boolean(),
  system: z.boolean(),
  updatedAt: z.string().nullable().openapi({ description: '尚未儲存過偏好時為 null（全部預設 true）' }),
}).openapi('Account_NotificationPreferences');

export const Account_NotificationPreferencesResponse = z.object({
  preferences: Account_NotificationPreferences,
}).openapi('Account_NotificationPreferencesResponse');

export const Account_NotificationPatchBody = z.object({
  tripUpdates: z.boolean().optional(),
  invitations: z.boolean().optional(),
  system: z.boolean().optional(),
}).openapi('Account_NotificationPatchBody', { description: '至少帶一個欄位；出現其他欄位名稱或非 boolean 值 → 400' });

// ───────── profile ─────────

export const Account_ProfilePatchBody = z.object({
  displayName: z.string().max(50).nullable().optional().openapi({
    description: 'trim 後寫入（最多 50 字）；null 或空字串＝清除；省略＝不更新（但整個 body 沒有可更新欄位會 400）',
  }),
}).openapi('Account_ProfilePatchBody');

export const Account_Profile = z.object({
  id: z.string(),
  email: z.string(),
  emailVerified: z.boolean(),
  displayName: z.string().nullable(),
  avatarUrl: z.string().nullable(),
  createdAt: z.string(),
}).openapi('Account_Profile', { description: '形狀與 /api/oauth/userinfo 對齊' });

// ───────── sessions（以 OAuth grant 為單位） ─────────

export const Account_Session = z.object({
  sid: z.string().openapi({ description: 'OAuth grantId；DELETE /api/account/sessions/{sid} 用它撤銷' }),
  client_id: z.string(),
  ua_summary: z.string().openapi({ description: 'client 名稱（client_apps.app_name），查不到則為 client_id' }),
  ip_hash_prefix: z.null().openapi({ description: '恆為 null（oauth_models 不記錄 IP）；欄位保留是為了相容舊的 cookie session 形狀' }),
  created_at: z.string().openapi({ description: '該 grant 目前有效 token 的簽發時間（由到期時間回推），ISO 8601' }),
  last_seen_at: z.string().openapi({ description: '與 created_at 相同（oauth_models 沒有最後使用時間）' }),
  is_current: z.boolean().openapi({ description: '此請求所用的 access token 是否屬於該 grant' }),
}).openapi('Account_Session');

export const Account_SessionsList = z.object({
  current_sid: z.string().nullable().openapi({ description: '目前憑證的 grantId；查不到為 null' }),
  sessions: z.array(Account_Session).openapi({ description: '最多 100 筆，依簽發時間新到舊' }),
}).openapi('Account_SessionsList');

export const Account_SessionsRevokedOthers = z.object({
  ok: z.literal(true),
  revoked: z.number().int().openapi({ description: '被撤銷的 grant 數（不含目前這個）' }),
}).openapi('Account_SessionsRevokedOthers');

export const Account_SessionRevoked = z.object({
  ok: z.literal(true),
  revoked_sid: z.string(),
}).openapi('Account_SessionRevoked');

// ───────── stats ─────────

export const Account_Stats = z.object({
  tripCount: z.number().int(),
  totalDays: z.number().int(),
  collaboratorCount: z.number().int(),
}).openapi('Account_Stats', { description: 'service token（沒有 user）會得到三個 0，而不是 401' });

// ───────── dev apps ─────────

export const Account_DevAppCreateBody = z.object({
  app_name: z.string().min(2).max(80),
  redirect_uris: z.array(z.string()).min(1).max(10).openapi({ description: 'https only（localhost／127.0.0.1／[::1] 可 http）；不可含 #fragment、userinfo、?query' }),
  client_type: z.enum(['public', 'confidential']).optional().openapi({ description: '預設 public' }),
  app_description: z.string().max(500).optional(),
  homepage_url: z.string().optional().openapi({ description: 'https（localhost 可 http）；空字串視為未提供' }),
  allowed_scopes: z.array(z.enum(['openid', 'profile', 'email', 'offline_access'])).optional().openapi({
    description: '只允許這四個；省略或空陣列＝[openid, profile, email]。companion／ops:* 一律 400',
  }),
}).openapi('Account_DevAppCreateBody');

export const Account_DevAppCreated = z.object({
  client_id: z.string(),
  client_secret: z.string().nullable().openapi({ description: '只有 confidential 會有，且只在此回應出現一次；public 為 null' }),
  app_name: z.string(),
  client_type: z.enum(['public', 'confidential']),
  status: z.literal('pending_review'),
  redirect_uris: z.array(z.string()),
  allowed_scopes: z.array(z.string()),
}).openapi('Account_DevAppCreated');

/** 列表用：與明細相比**沒有** app_logo_url、owner 欄位。 */
export const Account_DevAppSummary = z.object({
  client_id: z.string(),
  client_type: z.string(),
  app_name: z.string(),
  app_description: z.string().nullable(),
  homepage_url: z.string().nullable(),
  redirect_uris: z.array(z.string()),
  allowed_scopes: z.array(z.string()),
  status: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
}).openapi('Account_DevAppSummary');

export const Account_DevAppList = z.object({ apps: z.array(Account_DevAppSummary) }).openapi('Account_DevAppList');

export const Account_DevApp = z.object({
  client_id: z.string(),
  client_type: z.string(),
  app_name: z.string(),
  app_description: z.string().nullable(),
  app_logo_url: z.string().nullable(),
  homepage_url: z.string().nullable(),
  redirect_uris: z.array(z.string()),
  allowed_scopes: z.array(z.string()),
  status: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
}).openapi('Account_DevApp');

export const Account_DevAppPatchBody = z.object({
  app_name: z.string().min(2).max(80).optional(),
  app_description: z.string().nullable().optional(),
  app_logo_url: z.string().nullable().optional().openapi({ description: 'https（localhost 可 http）；null／空字串＝清除' }),
  homepage_url: z.string().nullable().optional(),
  redirect_uris: z.array(z.string()).min(1).max(10).optional(),
  allowed_scopes: z.array(z.enum(['openid', 'profile', 'email', 'offline_access'])).min(1).optional(),
}).openapi('Account_DevAppPatchBody', { description: '至少一個欄位；不能改 client_id／client_type／status／owner' });

export const Account_DevAppSuspended = z.object({
  ok: z.literal(true),
  suspended_client_id: z.string(),
}).openapi('Account_DevAppSuspended', { description: '軟刪除：status 改為 suspended，資料保留' });

// ───────── permissions ─────────

export const Account_PermissionRole = z.enum(['member', 'viewer']).openapi('Account_PermissionRole');

export const Account_PermissionRow = z.object({
  id: z.number().int().openapi({ description: 'trip_permissions 主鍵；PATCH／DELETE /api/permissions/{id} 用它' }),
  email: z.string().nullable().openapi({ description: 'LEFT JOIN users；使用者列遺失時為 null' }),
  displayName: z.string().nullable(),
  tripId: z.string(),
  role: z.string().openapi({ description: 'owner／member／viewer' }),
  userId: z.string().nullable(),
}).openapi('Account_PermissionRow');

export const Account_PermissionList = z.array(Account_PermissionRow).openapi('Account_PermissionList', {
  description: '直接是陣列（不是包在物件裡），依 email 排序',
});

export const Account_PermissionCreateBody = z.object({
  email: z.string().openapi({ description: '被邀請者 email；格式不符 → 400' }),
  tripId: z.string(),
  role: Account_PermissionRole.optional().openapi({ description: '預設 member；owner 不能經邀請授予' }),
}).openapi('Account_PermissionCreateBody');

/**
 * 兩個分支都回 201 且 status 恆為 'invitation_sent'（刻意讓「email 是否已註冊」從回應看不出來）：
 * - email 已註冊且已驗證 → 直接加入，回 `id`（trip_permissions 主鍵）。
 * - 其他 → 建立邀請 token，回 `expiresAt`。
 * 兩個欄位互斥，所以用 union。
 */
export const Account_PermissionCreated = z.union([
  z.object({ ok: z.literal(true), status: z.literal('invitation_sent'), email: z.string(), id: z.number().int() }),
  z.object({ ok: z.literal(true), status: z.literal('invitation_sent'), email: z.string(), expiresAt: z.string() }),
]).openapi('Account_PermissionCreated');

export const Account_PermissionPatchBody = z.object({
  role: Account_PermissionRole,
}).openapi('Account_PermissionPatchBody');

export const Account_PermissionUpdated = z.union([
  z.object({ ok: z.literal(true), unchanged: z.literal(true) }),
  z.object({ ok: z.literal(true), role: Account_PermissionRole }),
]).openapi('Account_PermissionUpdated', { description: '角色沒變 → { ok, unchanged: true }；有變 → { ok, role }' });

// ───────── invitations ─────────

export const Account_InvitationPreview = z.object({
  tripId: z.string(),
  tripTitle: z.string(),
  invitedEmail: z.string(),
  role: z.enum(['member', 'viewer']),
  inviterDisplayName: z.string().nullable(),
  inviterEmail: z.string(),
  expiresAt: z.string(),
}).openapi('Account_InvitationPreview');

export const Account_PendingInvitation = z.object({
  id: z.string().openapi({ description: 'token_hash（不是原始 token）；僅作列表的穩定識別，撤銷請用 POST /api/invitations/revoke（tripId＋email）' }),
  invitedEmail: z.string(),
  createdAt: z.string(),
  expiresAt: z.string(),
  daysRemaining: z.number().int(),
  isExpired: z.boolean(),
}).openapi('Account_PendingInvitation');

export const Account_PendingInvitationList = z.object({
  items: z.array(Account_PendingInvitation).openapi({ description: '最多 100 筆，新到舊；包含已過期但未接受的' }),
}).openapi('Account_PendingInvitationList');

export const Account_InvitationsQuery = z.object({
  token: z.string().optional().openapi({ description: '公開預覽（不需登入）。與 tripId 同時出現時以 tripId 為準' }),
  tripId: z.string().optional().openapi({ description: '列出該行程 pending 邀請（需登入且為行程擁有者）' }),
});

export const Account_InvitationAcceptBody = z.object({
  token: z.string().openapi({ description: '邀請信中的原始 token' }),
}).openapi('Account_InvitationAcceptBody');

export const Account_InvitationAccepted = z.object({
  ok: z.literal(true),
  tripId: z.string(),
  tripTitle: z.string(),
}).openapi('Account_InvitationAccepted');

export const Account_InvitationRevokeBody = z.object({
  tripId: z.string(),
  email: z.string(),
}).openapi('Account_InvitationRevokeBody');

export const Account_InvitationRevoked = z.object({
  ok: z.literal(true),
  revoked: z.number().int(),
}).openapi('Account_InvitationRevoked');

export const Account_PermissionsQuery = z.object({ tripId: z.string().openapi({ description: '必填；缺少 → 400' }) });

/** GET /api/invitations 依參數回兩種形狀：?tripId= → { items }；?token= → 預覽。 */
export const Account_InvitationsGetResponse = z.union([Account_PendingInvitationList, Account_InvitationPreview]).openapi('Account_InvitationsGetResponse');

/** 三個受管制入口（建立請求、行程健檢、AI 筆記生成）的 403：沒有寫權限，或 AI 資料同意未滿足。 */
export const AiConsentGated403 = {
  description:
    '沒有此行程的寫入權限（PERM_DENIED）；或 AI 資料同意未滿足：行程擁有者自己送出但未同意 AI_CONSENT_REQUIRED（error 帶 requiredVersion 與送出者的 status）、旅伴送出但行程擁有者未同意 AI_CONSENT_OWNER_REQUIRED（只帶 requiredVersion，不帶 status；旅伴自己不需同意），且不建立請求',
  schema: z.union([ApiError, AiConsentGateError]),
};

// ───────── 存取權杖（ADR-0014，camelCase） ─────────

const AccessScopeSchema = z.enum(['trips:read', 'trips:write', 'trips:delete', 'trips:manage', 'favorites:read', 'favorites:write'])
  .openapi({ description: '存取範圍（只是上限，實際能做的事再與成員角色取交集）' });

export const Account_TripRange = z.union([
  z.object({ kind: z.literal('all') }),
  z.object({ kind: z.literal('selected'), tripIds: z.array(z.string().min(1).max(100)).min(1).max(50) }),
]).openapi('Account_TripRange', { description: '行程範圍：全部行程（每次請求即時判定），或指定行程（建立時必須是自己目前所屬的行程）' });

export const Account_AccessTokenCreateBody = z.object({
  name: z.string().trim().min(1).max(50).openapi({ description: '名稱（讓使用者辨認用途，例如 MuseBot），1–50 字' }),
  scopes: z.array(AccessScopeSchema).min(1).optional().openapi({ description: '存取範圍；沒帶預設只有 trips:read' }),
  tripRange: Account_TripRange.optional().openapi({ description: '行程範圍；沒帶預設全部行程' }),
  expiresInDays: z.number().int().min(1).max(90).openapi({ description: '幾天後到期，1–90，必填（介面預設 30 天由 client 帶）。另有閒置失效：最後一次使用（從未使用則自建立起）超過 90 天即失效' }),
}).openapi('Account_AccessTokenCreateBody');

export const Account_AccessToken = z.object({
  id: z.string(),
  name: z.string(),
  tokenHint: z.string().openapi({ description: '明文末 4 碼（辨認用）' }),
  scopes: z.array(AccessScopeSchema),
  tripRange: Account_TripRange,
  expiresAt: z.string().openapi({ description: '到期時間（ISO 8601）' }),
  lastUsedAt: z.string().nullable().openapi({ description: '最後使用時間（ISO 8601）；沒用過為 null' }),
  createdAt: z.string().openapi({ description: '建立時間（ISO 8601）' }),
}).openapi('Account_AccessToken');

export const Account_AccessTokenCreated = z.object({
  token: z.string().openapi({ description: '存取權杖明文（`tripline_pat_` 開頭）。只在這裡出現一次，伺服器只存雜湊' }),
  accessToken: Account_AccessToken,
}).openapi('Account_AccessTokenCreated');

export const Account_AccessTokenList = z.object({ accessTokens: z.array(Account_AccessToken) }).openapi('Account_AccessTokenList');

export const Account_AccessTokenRevoked = z.object({ ok: z.literal(true), revokedId: z.string() }).openapi('Account_AccessTokenRevoked');
