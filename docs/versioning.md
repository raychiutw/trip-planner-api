# 版號規則

格式是 `主版.次版.修訂`（`x.y.z`），四個 repo 各自獨立編號，不必相同。

| 遞增 | 什麼時候 |
|---|---|
| 主版 `x` | 舊版不能再用，或產品大改版。由擁有者決定 |
| 次版 `y` | 新功能，或使用者明顯感覺得到的改變；修訂歸零 |
| 修訂 `z` | 修正問題、小幅調整 |

- 一版有多項改動時，取最高的一級。
- 版號只增不減，發過的不重用。
- 只改文件或 CI、使用者不受影響時，不遞增版號。
- 功能 PR 不改版號；發版 PR 集中改版號與 `CHANGELOG.md`。只有一個 PR 的版本可以直接在那個 PR 改。
- `CHANGELOG.md` 寫使用者看得懂的變更並附票號。

## 這個 repo

發版時一起改 `package.json`、`package-lock.json`、`CHANGELOG.md`；不一致時 `tests/version.test.ts` 會失敗。

- 相容的新增（新端點、新的選填欄位）遞增次版；會讓現有 Web 或 App 壞掉的改動要先跟擁有者確認。
- 合併進 `master` 就部署 stage，並由 `release-tag.yml` 建立 `v<x.y.z>` tag 與 GitHub Release。版號沒變就不建立。
- 正式環境手動部署，要帶 commit：`npx wrangler deploy --env production --var "GIT_SHA:$(git rev-parse HEAD)"`。
- 執行中的版本看 `GET /api/health` 的 `version` 與 `sha`。tag 代表版本已定案，不代表正式環境已部署。
