-- CIMD（OAuth Client ID Metadata Document）client 的快取（raychiutw/trip-planner-api#113、ADR-0014）。
--
-- MCP client（Claude 等）以「metadata document 的 HTTPS 網址」當 client_id，授權伺服器抓文件取得 client 名稱與回呼網址。
-- 這張表只存驗證通過的文件內容，不是 client 註冊：
--   - 授權流程依 expires_at 決定要不要重抓（尊重文件的 Cache-Control，上下限見 src/lib/oauth-server/cimd.ts）；
--     抓取失敗或文件無效一律不寫入（CIMD 草案 §4.4：不得快取錯誤與無效文件）。
--   - 過期的列不刪：「已連結的應用」與同意頁的公開品牌資訊（client-info）只讀快取顯示名稱，不會為了顯示而對外連線。
-- 不含使用者資料（沒有 user_id），刪帳號不需處理。純加法：只建表。
--
-- 欄位：
--   client_id      metadata document 的網址（＝文件內的 client_id，完全相同）
--   client_name    文件的 client_name（必填）
--   client_uri     文件的 client_uri（選填）
--   logo_uri       文件的 logo_uri（選填）
--   redirect_uris  文件的 redirect_uris，JSON 陣列（已驗證：https 或 loopback http）
--   fetched_at     抓取時間（epoch 毫秒）
--   expires_at     快取到期（epoch 毫秒）；之後的授權請求會重抓

CREATE TABLE oauth_cimd_clients (
  client_id      TEXT PRIMARY KEY,
  client_name    TEXT NOT NULL,
  client_uri     TEXT,
  logo_uri       TEXT,
  redirect_uris  TEXT NOT NULL,
  fetched_at     INTEGER NOT NULL,
  expires_at     INTEGER NOT NULL
);
