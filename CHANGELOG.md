# Changelog

格式依 [Keep a Changelog](https://keepachangelog.com/zh-TW/1.1.0/)。每一版寫對 api 使用者（Web、App、Bot）的影響，版號規則見 [docs/versioning.md](docs/versioning.md)。

## [Unreleased]

## [0.9.6] - 2026-12-29

### 修正

- `POST /api/trips/import` 有兩天的 `dayNum` 重複時，回 400 `DATA_VALIDATION` 並指出是哪一天，不再回 503。小數會先截成整數，沒填或 0 時以排列順序為準（#199）。

## [0.9.5] - 2026-12-29

### 修正

- `POST /api/trips/import` 的文字欄位是物件或陣列時，回 400 `DATA_VALIDATION` 並指出欄位位置（例如 `days[0].timeline[0].note`），不再回 500，也不再存成 `[object Object]`。現有匯出檔照常可以匯入（#198）。

## [0.9.4] - 2026-12-28

### 修正

- 請求內容的欄位型別不對（例如 `email` 是數字、`name` 是物件），或把不可清空的欄位設成 `null` 時，一律回 400 `DATA_VALIDATION` 並指出欄位，不再回 500 或 503。原本可接受的型別不變，例如以字串送出的數字（#196）。
- `PATCH /api/pois/{id}` 改名後和同類型的既有景點重複時，回 409 `DATA_CONFLICT`，不再回 500（#196）。
- `POST /api/pois/find-or-create` 與 `POST /api/trips/{id}/entries/{eid}/trip-pois` 的 `type` 不在支援清單時，回 400，不再回 500 或 503（#196）。

## [0.9.3] - 2026-12-28

### 修正

- 請求內容是合法 JSON 但不是物件（`null`、數字、字串、陣列）時，一律回 400，不再回 500。多數端點回 `DATA_VALIDATION`；`POST /api/oauth/revoke` 維持 OAuth 格式的 `invalid_request`（#194）。

## [0.9.2] - 2026-12-28

### 變更

- 底層框架 Hono 升級到 5，包含多項安全修正；請求與回應格式不變（#188）。

## [0.9.1] - 2026-12-28

### 修正

- 登入憑證更新到一半時換頁或斷線，不再被登出：60 秒內由同一把裝置金鑰再送舊的 refresh token，而且換發的憑證還沒再更新過，會重新換發。沒有綁定裝置金鑰的登入不變，重複使用仍會撤銷整個登入（raychiutw/trip-planner#1983）。

## [0.9.0] - 2026-12-27

### 新增

- 刪除行程筆記（`DELETE /api/trips/{id}/notes/{section}/{rowId}`）可以帶選填的 `expectedVersion`，和目前版本不符時回 409 `STALE_ENTRY`，不刪除。沒帶時行為不變。MCP 的刪除筆記工具也能帶（raychiutw/trip-planner#1965）。

## [0.8.0] - 2026-12-25

### 新增

- 只用 Google 登入過、沒有密碼的帳號，也能從忘記密碼（`POST /api/oauth/forgot-password`）收到信，設定第一組密碼。回應內容不變，不存在的信箱仍不寄信（#184）。

## [0.7.1] - 2026-12-25

### 修正

- 分享連結的到期日超過一年、已過去或格式不對時，建立與修改改回 400 `SHARE_EXPIRY_INVALID`；以前會不提醒就存成永不到期。不傳或傳 `null` 仍代表永久（#182）。

## [0.7.0] - 2026-12-24

### 新增

- 登出單一或其他所有裝置（`DELETE /api/account/sessions`、`DELETE /api/account/sessions/{sid}`）可以帶選填的 `password`，密碼正確才登出；輸錯太多次會暫時鎖住。沒帶時行為不變（#179）。

## [0.6.0] - 2026-12-24

### 新增

- 連結預覽專用的公開端點 `GET /api/og/share/:token` 與 `GET /api/og/trips/:id`，只回行程名稱、國家、前三個目的地與日期起訖，不計瀏覽次數、不限流（trip-planner#1627）。

## [0.5.0] - 2026-12-24

### 變更

- 登入用的 access token、refresh token、授權碼，以及密碼重設與 email 驗證連結，伺服器改為只存雜湊值。更新後所有人都要重新登入一次，Claude.ai 等 MCP 連線要重新授權，尚未使用的密碼重設與 email 驗證連結會失效；個人存取權杖不受影響（#114）。

### 維護

- 更新相依套件：hono 4.13.28、MCP SDK 2.6、wrangler 4.176 等，以及 GitHub Actions（#169、#170、#100、#101、#133）。

## [0.4.0] - 2026-12-24

### 修正

- `/api/health` 會實際確認伺服器的 Google Maps 金鑰：被 Google 拒絕時 `googleMapsKey` 回報 `rejected`、`status` 為 `degraded`，不再顯示 `ok`（trip-planner-agent#59）。
- Google 呼叫失敗時，拒絕原因會寫進伺服器紀錄，API 回應內容不變（trip-planner-agent#59）。

## [0.3.1] - 2026-12-23

### 移除

- 刪除資料庫中已停用的每日住宿欄位與飯店停車場關聯，API 的讀寫行為不變（trip-planner#1899）。

## [0.3.0] - 2026-12-23

### 新增

- MCP 新增 `patchDay`、`addDay`、`shiftTripDates`、`updateTrip`、`patchTravel`、`patchEntryPoi`（需要 trips:write）、`deleteDay`（需要 trips:delete）與 `setTripPublished`（需要 trips:manage），Bot 可以修改行程的全部資料（trip-planner#1899）。
- `PATCH /api/trips/:id/days/:num` 修改當日標題（trip-planner#1899）。
- 交通段可以存說明（`description`，最多 200 字），重算交通時保留（trip-planner#1899）。
- 行程、天、交通段與行程項目的 POI 都回報 `version`，寫入時可帶 `expectedVersion` 避免覆蓋別人的修改（trip-planner#1899）。
- 行程項目的 POI 可以修改訂位連結（trip-planner#1899）。

### 變更

- MCP 的 `patchPoi` 只接受可查證的事實，不再能改所有行程共用的名稱、說明與備註（trip-planner#1899）。
- 委派憑證（Bot）改行程公開狀態需要 trips:manage，刪除一天需要 trips:delete（trip-planner#1899）。
- `saveHealthReport` 接受讀取時回傳的 `actionTarget`（trip-planner#1899）。

### 移除

- 每日住宿（`hotel`）與飯店停車場：讀取不再回傳，整天覆寫帶 `hotel` 會回 400。飯店是一般行程項目；匯入舊檔時自動轉成當天最後一個停留點（trip-planner#1899）。

## [0.2.1] - 2026-12-23

### 變更

- stage 的 `/api/health` 改為回報自己的測試版號，正式環境照舊回報正式版號（#147）。

## [0.2.0] - 2026-12-23

### 新增

- `GET /api/health` 回報目前執行的 `version`，部署時有帶 commit 就一併回報 `sha`；`/openapi.json` 的 `info.version` 與它一致。
- 目的地可以存國家，行程會記錄哪些國家是由目的地帶入的；既有資料已回填（trip-planner#1891）。

## [0.1.0] - 2026-12-16

- 起始版本：從舊入口拆出的 api 與既有功能。
