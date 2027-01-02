# API 契約：下游怎麼取得與比對

正式環境的 `GET /openapi.json` 就是目前正式版的契約。公開、不需憑證，部署正式版時自動更新，沒有另外的發佈流程：

```
https://trip-planner-api-production.lean-lean.workers.dev/openapi.json
```

- **讀取方式**：從 CI 或 `curl` 直接 GET。瀏覽器跨來源讀取會被 CORS 擋下（403，只放行 Web 的網址）。
- **版本**：`info.version`，等於正式版的 `package.json` 版號。已合併但還沒部署到正式環境的改動不在裡面。
- **雜湊**：去掉 `info.version`、鍵排序、壓成一行後的 SHA-256。只升版號、契約沒變時雜湊不變。

```bash
# 完整內容（CI 用 sha256sum，macOS 用 shasum -a 256）
jq -cS 'del(.info.version)' openapi.json | sha256sum

# 只看結構：再去掉說明文字。欄位名稱剛好叫 description 的不受影響（它的值是物件，不是字串）
jq -cS 'del(.info.version) | walk(if type == "object" then with_entries(select((.key != "description" and .key != "summary") or (.value | type) != "string")) else . end)' openapi.json | sha256sum
```

同一份程式的輸出逐位元相同，不受部署環境的設定影響（`tests/published-contract.test.ts` 守住），所以雜湊不同就代表契約不同。
