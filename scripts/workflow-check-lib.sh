#!/bin/sh
# check-staging-workflow.sh 與 check-production-workflow.sh 共用的小工具(用 . 載入)。
# 需要先設好 $file。以文字比對守結構:workflow 的縮排風格固定(job 在 2 格、needs 寫成單行 [a, b])。
fail=0
need() { # 說明 pattern
  if ! grep -qE -- "$2" "$file"; then echo "$file 缺少:$1" >&2; fail=1; fi
}
forbid() { # 說明 pattern
  if grep -qE -- "$2" "$file"; then echo "$file 不可以有:$1" >&2; fail=1; fi
}
# 印出某個 job 的區塊(從 "  <名稱>:" 到下一個 2 格縮排的 key 之前)
job_block() {
  awk -v j="  $1:" '$0 == j { on = 1; print; next } on && /^  [A-Za-z_-]+:/ { exit } on { print }' "$file"
}
job_need() { # job 說明 pattern
  if ! job_block "$1" | grep -qE -- "$3"; then echo "$file 的 job $1 缺少:$2" >&2; fail=1; fi
}
job_forbid() { # job 說明 pattern
  if job_block "$1" | grep -qE -- "$3"; then echo "$file 的 job $1 不可以有:$2" >&2; fail=1; fi
}
# 縮排 2 格的 key 是否存在
has_job() { grep -qE "^  $1:" "$file" || { echo "$file 缺少 job:$1" >&2; fail=1; return 1; }; }

# ---- 全 workflow 共通的結構式不變式:node scripts/check-workflow-hygiene.mjs(解析 YAML,不靠縮排) ----
# 不容錯(||、set +e、continue-on-error)、secrets 只在步驟層 env、checkout 不指定 ref、Cloudflare 憑證只給 wrangler 步驟。
hygiene_scan() {
  node "$(dirname "$0")/check-workflow-hygiene.mjs" "$1" || fail=1
}
