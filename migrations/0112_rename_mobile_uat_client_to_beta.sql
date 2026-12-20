-- 行動端 UAT client 改名為 Beta（raychiutw/trip-planner.flutter#687：Tripline Beta 是獨立的 App，連 stage）。
-- tripline-mobile-uat → tripline-mobile-beta；回跳 /mobile/uat/oauth/callback → /mobile/beta/oauth/callback。
--
-- 同一列改名（client_apps 沒有外鍵被引用），scope、first_party、狀態照舊；redirect_uris 只換掉 UAT 回跳這一個值，
-- 營運端自加的值保留；格式壞掉時不動 redirect_uris（比照 0103–0105）。
-- 舊 client 的同意與 token 存在 oauth_models 的 payload，改名後沒有對應的 client，一併刪除（要重新登入）。
-- 冪等：已改名就不符合 WHERE。Beta App 尚未上架，沒有使用中的舊版要相容。

UPDATE client_apps
SET client_id = 'tripline-mobile-beta',
    app_name = 'Tripline Mobile Beta',
    app_description = 'Tripline Flutter Beta',
    redirect_uris = CASE
      WHEN json_valid(redirect_uris) AND json_type(redirect_uris) = 'array' THEN (
        SELECT json_group_array(
          CASE value
            WHEN 'https://trip-planner-dby.pages.dev/mobile/uat/oauth/callback'
            THEN 'https://trip-planner-dby.pages.dev/mobile/beta/oauth/callback'
            ELSE value
          END)
        FROM json_each(client_apps.redirect_uris))
      ELSE redirect_uris
    END,
    updated_at = datetime('now')
WHERE client_id = 'tripline-mobile-uat'
  AND NOT EXISTS (SELECT 1 FROM client_apps WHERE client_id = 'tripline-mobile-beta');

DELETE FROM oauth_models
WHERE json_extract(payload, '$.client_id') = 'tripline-mobile-uat'
   OR json_extract(payload, '$.clientId') = 'tripline-mobile-uat';
