-- 存取權杖（raychiutw/trip-planner#1768、ADR-0014）：使用者自己產生、貼進第三方工具的長效憑證，只能用在公開 MCP（/mcp）。
--
-- 獨立資料表，不放進 oauth_models（那裡以明文 token 當主鍵）。只存 SHA-256 雜湊（base64url），明文只在建立當下回傳一次。
-- 純加法：只建表與索引。
--
-- 欄位：
--   id           憑證 id（`at_` + UUID），AuthData.delegated.credentialId 與稽核都用它
--   token_hash   SHA-256(明文) 的 base64url，查表用（UNIQUE）
--   token_hint   明文末 4 碼，列表時讓使用者辨認
--   scopes       存取範圍，JSON 陣列（ACCESS_SCOPES 的子集），至少一個
--   trip_range   行程範圍，JSON：{"kind":"all"} 或 {"kind":"selected","tripIds":[...]}
--   expires_at   到期時間（epoch 毫秒），必有；驗證時已過期即拒絕。到期政策與閒置失效見 #1772
--   last_used_at 最後使用時間（epoch 毫秒）
--   revoked_at   撤銷時間（epoch 毫秒）；NULL＝未撤銷。撤銷保留列（列表、稽核用）
--   created_at   建立時間（epoch 毫秒）
--
-- 刪除帳號時以外鍵 ON DELETE CASCADE 連動刪除。

CREATE TABLE access_tokens (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  token_hash    TEXT NOT NULL UNIQUE,
  token_hint    TEXT NOT NULL,
  scopes        TEXT NOT NULL,
  trip_range    TEXT NOT NULL,
  expires_at    INTEGER NOT NULL,
  last_used_at  INTEGER,
  revoked_at    INTEGER,
  created_at    INTEGER NOT NULL
);

CREATE INDEX idx_access_tokens_user ON access_tokens(user_id, revoked_at);
