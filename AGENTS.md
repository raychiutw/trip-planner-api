# trip-planner-api

Tripline 的 API 與公開 MCP（Cloudflare Workers + D1）。開發、migration 與部署說明見 `README.md`。

## 版號規則

格式是 `主版.次版.修訂`（`x.y.z`）。Tripline 四個 repo（Web、API、App、Agent）各自獨立編號，不必相同。

| 遞增 | 什麼時候 |
|---|---|
| 主版 `x` | 舊版不能再用，或產品大改版。由擁有者決定 |
| 次版 `y` | 新功能，或使用者明顯感覺得到的改變；修訂歸零 |
| 修訂 `z` | 修正問題、小幅調整 |

- 一版有多項改動時，取最高的一級。
- 版號只增不減，發過的不重用。
- 只改文件或 CI、使用者不受影響時，不遞增版號。
- 功能 PR 不改版號；發版 PR 集中改版號與 CHANGELOG。只有一個 PR 的版本可以直接在那個 PR 改。
- `CHANGELOG.md` 寫使用者看得懂的變更並附票號。
- 相容的新增（新端點、新的選填欄位）遞增次版；會讓現有 Web 或 App 壞掉的改動先跟擁有者確認。
- 發版要改的檔案與流程：`docs/versioning.md`。改規則時兩邊一起改。
