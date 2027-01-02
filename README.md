# trip-planner-api

Tripline 的後端 **api** 專案（Cloudflare Worker + Hono）。拆分計畫見
[trip-planner#1462](https://github.com/raychiutw/trip-planner/issues/1462) 與 ADR-0011。

- 契約：由 zod schema 產出 OpenAPI，`GET /openapi.json`。下游的取得與比對方式見 [docs/api-contract.md](docs/api-contract.md)。
- 目前是骨架（T7）：只有 `GET /api/health`。其餘 handler 依 #1474～#1476 逐批改寫。
- 基準測試：`tests/` 的案例從舊入口原樣搬來，同一份行為舊入口與新 api 都要通過。

```bash
npm ci
npm run typecheck && npm test
npm run dev        # wrangler dev

# 換目標：同一份形狀斷言指向已啟動的 api
API_BASE_URL=http://127.0.0.1:8787 npm test
```

## 供應鏈與 CI 防護（T8）

`tests/ci-hardening.test.ts` 守住 `.github/` 的形狀：Action 一律以 commit SHA 釘版本、每個 workflow 宣告最小權限、
CI 有 `npm audit --audit-level=high` 與 PR 的 dependency review、CodeQL 靜態分析、dependabot 涵蓋 npm 與 Actions。

### 合併後不重跑 PR 測過的內容

PR 的 CI 測完後會上傳名為 `ci-tree-<tree sha>` 的 artifact，記下實際測過的 tree（GitHub 試合併的結果）。合併進 `master` 時，
`scripts/verified-tree.sh` 比對合併 commit 的 tree；與整個 run 成功的那次 PR CI 完全相同，就略過 `ci.yml` 的兩個 job 與
`deploy-staging.yml` 的測試。

- 照常跑完整驗證：直接 push 的一般 commit、squash 合併、內容不同、紀錄過期（7 天）、API 查不到或失敗。
- 一律執行：migration 閘門、CodeQL（更新警示的基準）、production 部署前的 CI 檢查與測試。
- `scripts/check-ci-workflow.sh` 守住略過的條件；改 `ci.yml` 的步驟時要同步改 `scripts/ci-workflow-required.rb`。

### GitHub 端設定（不在 repo 內，需留意是否仍成立）

- Secret scanning 與 push protection：啟用（public repo）。
- Dependabot alerts 與 security updates：啟用。
- `master` 的 branch protection：需 PR、1 位 approving review（含 CODEOWNERS）、必過檢查
  `ci`、`analyze`、`dependency-review`、不可 force push／刪除。
  `enforce_admins` 為 false：單人維護時擁有者可在緊急時繞過，但繞過本身會留在稽核紀錄。

### 部署用 Cloudflare token

Cloudflare 的 API token 只能限定到「帳號」這一層，**無法限定到單一 Worker**。目前能做到的最小範圍：

- 權限：Account → Workers Scripts → Edit；Account → D1 → Edit（migration 需要）。
- 資源：只選這個帳號，不給 Zone 層權限。
- 只放在本 repo 的 GitHub secret `CLOUDFLARE_API_TOKEN`，不放進任何 workflow 檔、log 或 `.dev.vars`。
- 要真正隔離到單一 Worker，需要獨立的 Cloudflare 帳號；這是已知的殘留風險。

## 發版與部署

照 purrdr.ios 的 beta／正式分流：

- **Stage（自動）**：合併進 `master` 就由 `deploy-staging.yml` 部署到 stage（頂層 `wrangler.toml`：Worker `trip-planner-api`、D1 `trip-planner-db-staging`）。
  只改文件（`**/*.md`、`docs/**`）的合併不部署；沒有手動入口（同一個 commit 重新部署用 Re-run）；repo variable `DEPLOY_ENABLED` 為 `true` 才會跑。
  stage 的 `APP_VERSION` 是遞增的 beta 版本（`scripts/beta-version.sh`：max(最近正式 tag 的 x.y.(z+合併數)、`package.json` 版本)）。
- **Production（手動）**：維護者在 Actions 手動觸發 `deploy-production.yml`（只能在 `master`、綁 environment `production`、不設審核人）：
  preflight → CI 已過 → stage 健康且 sha 與要部署的 commit 相同 → 驗證 → production migration → 部署 → 事後 `/api/health` 檢查 → 建 `v<版本>` Release。
  每個階段是獨立 job，部署途中網路逾時時按 Re-run failed jobs 只會重跑失敗的那段。
- **發版 PR**：依 [docs/versioning.md](docs/versioning.md) 遞增 `package.json` 的 `version`，並在 `CHANGELOG.md` 寫 `## [x.y.z] - 日期` 段落（白話寫對 api 使用者的影響）；版本必須大於最近的 `v<x.y.z>` tag。
  發版後 production 的 `/api/health` 會回報 `version` 與 `sha`。
- **守門**：`scripts/check-staging-workflow.sh`、`scripts/check-production-workflow.sh` 守兩支部署 workflow 的結構，`scripts/tests/*-test.sh` 以 mutation 證明守門有效，CI 的 `release-guards` job 會跑。

## Migration（T15）

migration 歸本 repo 管理，`migrations/` 的 0001～0096 是從舊入口（trip-planner）帶來的基準線。

- **只加不刪**：`node scripts/migration-gate.ts` 擋下編號大於基準線的新 migration 出現任何 `DROP`、`RENAME`
  （含 `ALTER TABLE … RENAME／DROP COLUMN`、`PRAGMA writable_schema`）；改動或刪除基準線內的舊檔、跳號、重複編號、
  檔名格式不對也都失敗。舊入口存在期間隨時要能切回，所以新 schema 必須與舊程式碼相容。
  - **例外（已於 trip-planner#1866 完成）**：ADR-0018 對 `trip_requests`、`requests`、`companion_request_actions`（及 `trip_note_ai_jobs`、`trip_note_ai_exclusions`、兩個 `request_id` 欄位）的 DROP 已由 0119 完成；gate 邏輯沒改，是以 `--write-baseline` 人工審查後把基準線推進到 0119 放行。
  - **例外（trip-planner#1899）**：0123 刪除已停用的每日住宿欄位 `trip_days.hotel_poi_id` 與飯店停車場關聯，同樣以 `--write-baseline` 人工審查後放行。
- **fail closed**：目錄或基準線檔讀不到、沒有任何 migration，結束碼是 2（沒檢查），不是通過。
- **部署順序**：stage 與 production 都是 閘門 → 測試（stage 在 tree 已由 PR 驗證時略過）→ `wrangler d1 migrations apply DB --remote` → `wrangler deploy`，
  migration 一定先於程式碼；migration 失敗不自動重試。細節見「發版與部署」。
- 新增 migration：下一個編號（目前是 0124）、`NNNN_name.sql`、純加法。舊入口那邊尚未合併的 0097（#1458，只是資料更新）
  合併後，需要把它同步成本 repo 的 0097。
- 重新產生基準線（人工審查後才提交）：`node scripts/migration-gate.ts --write-baseline`。
