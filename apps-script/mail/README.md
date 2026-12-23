# Tripline 寄信 Apps Script

api 的 `sendEmail`（`src/lib/email.ts`）在設定 `MAIL_APPS_SCRIPT_URL` + `MAIL_APPS_SCRIPT_SECRET` 後，改 POST 到這個 Web App，以部署者的 Gmail 寄出。兩者都未設定 = 寄信未設定（舊的 agent 寄信路徑已於 #1865 移除）。**兩個 secret 必須一起設**：只設其中一個會視為設定錯誤（寄信停用並在 log 警告）。

## 部署（擁有者）

1. <https://script.google.com> 建立新專案（用要當寄件人的 Gmail 帳號），**先改專案名稱再貼程式碼、存檔**：授權畫面的 App 名稱在第一次存檔時就定下，之後改名不會更新（2026-12-21 實測會一直顯示「未命名的專案」）。
2. 貼上 `Code.gs`；專案設定勾「顯示 appsscript.json」並貼上本目錄的 `appsscript.json`。
3. 專案設定 → 指令碼屬性，新增 `MAIL_SECRET` = 隨機長字串（例如 `openssl rand -hex 32`）。
4. 部署 → 新增部署 → 類型「網頁應用程式」：**執行身分＝我**、**誰可存取＝任何人**；首次會要求授權寄信權限。
5. 複製 Web App 網址（`https://script.google.com/macros/s/.../exec`）。
6. 設到正式 api：`wrangler secret put MAIL_APPS_SCRIPT_URL`、`MAIL_APPS_SCRIPT_SECRET`（值同步驟 3）。staging 不設 = 維持不寄信。
   - **上線順序（不可顛倒）**：正式 api 部署**之前**必須先設好這兩個 secret（舊寄信路徑已移除，沒設＝所有寄信都回「未設定」）→ 部署 api → 正式實寄一封確認 → 才輪到 agent 收尾。完整順序見 [agent README〈擁有者收尾順序〉](https://github.com/raychiutw/trip-planner-agent/blob/master/README.md)。
7. 改程式碼後要「管理部署 → 編輯 → 新版本」才會生效（網址不變）。

## 部署後必須實測（官方文件沒有保證的假設）

- `doPost` 拿不到 header：文件只列 `parameter`／`postData.contents` 等，所以密鑰放在內容。
- 回應會 302 轉到 `script.googleusercontent.com`：文件要求 client 跟隨轉址；api 用 `redirect: 'follow'`，成功與否看回應 JSON 的 `ok`，不看 HTTP status。
- 實測：
  `curl -sL -H 'Content-Type: text/plain' --data '{"secret":"<密鑰>","to":"<你的信箱>","subject":"t","html":"<p>t</p>"}' '<Web App 網址>'` 應回 `{"ok":true,...}` 並收到信；密鑰錯誤應回 `{"ok":false,"error":"unauthorized"}`。
  **不要加 `-X POST`**：curl 會在 302 轉址後仍用 POST，Google 的轉址目標只收 GET，回 405。不加時 curl 跟瀏覽器、`fetch` 一樣在 302 後改用 GET（2026-12-21 實測）。
- 再對自己觸發一次「忘記密碼」確認端到端收到信。

## 限制

Gmail 帳號每日寄信額度（一般 Gmail 約 100 封／日、Workspace 約 1500）；`MailApp.getRemainingDailyQuota()` 可查。
