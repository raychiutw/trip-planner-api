-- #114：秘密型 oauth_models 列改為只存 `h1:` ＋ SHA-256（base64url）。一次切換、不回填：
-- 清空所有明文的 access token、refresh token、授權碼、密碼重設與 email 驗證 token，全員需重新登入，
-- 尚未使用的密碼重設與 email 驗證連結失效，claude.ai 等第三方連線需重新授權。
--
-- 只有 DELETE，不動 schema。只刪這五種 model 中 id 不是 `h1:` 開頭的列：
--   保留 Consent（授權同意）、AuthRequest、SseTicket（本來就存雜湊）、DPoPJti 與任何其他 model。
--   已雜湊的列不刪，所以部署後重跑同一段 SQL（清掉 migration 與新程式碼上線之間舊程式碼寫入的明文列）
--   不會把已用新程式碼登入的人踢掉。冪等。
-- 用 substr 而非 LIKE：LIKE 對 ASCII 不分大小寫。合法 token 是 base64url，不含 `:`，不會被誤認為已雜湊。
-- 單向門：資料刪除後無法還原（D1 Time Travel 只能整庫回到過去）。

DELETE FROM oauth_models
WHERE name IN ('AccessToken', 'RefreshToken', 'AuthorizationCode', 'PasswordReset', 'EmailVerification')
  AND substr(id, 1, 3) <> 'h1:';
