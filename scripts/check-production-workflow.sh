#!/bin/sh
# 守住 production 部署 workflow 的結構;CI 的 release-guards job 與本機都能跑。
# 用法:scripts/check-production-workflow.sh [workflow 路徑]
# 這些都是「少了就可能把壞的或錯的東西部署到 production、或弄壞 production 資料庫」的條件。
set -eu
cd "$(dirname "$0")/.."
file="${1:-.github/workflows/deploy-production.yml}"
. scripts/workflow-check-lib.sh
[ -f "$file" ] || { echo "找不到 $file" >&2; exit 1; }

hygiene_scan "$file"

# 觸發:只有手動
need "workflow_dispatch 手動觸發" '^  workflow_dispatch:$'
forbid "push／pull_request／schedule／workflow_run／workflow_call 觸發" '^  (push|pull_request|pull_request_target|schedule|workflow_run|workflow_call):'
forbid "workflow_dispatch 帶輸入參數(不讓人指定別的 ref 或版本)" '^    inputs:'

# 限 master:每個會動東西的 job 都要自己檢查(不靠別的 job 的連帶跳過)
for j in check stage-health verify migrate deploy post-check github-release; do
  has_job "$j" && job_need "$j" "限 master(github.ref == 'refs/heads/master')" "github\\.ref == 'refs/heads/master'"
done

# environment:有機密的 job 綁 production(部署分支限定 master 在 GitHub 設定);不設審核人是明確決定
for j in migrate deploy; do
  job_need "$j" "environment: production" '^    environment: production$'
done
forbid "environment 的 reviewers(不加審核人是明確決定)" '(^|[^A-Za-z_])reviewers *:'
forbid "寬鬆權限" 'permissions: *write-all'
need "最上層最小權限" '^permissions:$'
need "production 自己的 concurrency 組(不與 stage 共用;固定名稱,兩次部署才會排隊序列化)" '^  group: deploy-production$'
need "不取消進行中的部署" '^  cancel-in-progress: false$'

# 順序(needs 鏈):preflight → check → test → stage-health → verify → migrate → deploy → post-check → github-release
job_need check "等 preflight" '^    needs: \[preflight\]$'
job_need test "等 check" '^    needs: \[check\]$'
job_need stage-health "等 check 與 test" '^    needs: \[check, test\]$'
job_need verify "等 stage-health" '^    needs: \[stage-health\]$'
job_need migrate "等 verify" '^    needs: \[verify\]$'
job_need deploy "等 migrate(migration 先於程式碼)" '^    needs: \[migrate\]$'
job_need post-check "等 deploy" '^    needs: \[deploy\]$'
job_need github-release "等 post-check" '^    needs: \[post-check\]$'
# job 在檔案裡的出現順序也要與執行順序一致(避免看起來順序是對的、實際不是)
order="$(grep -E '^  (preflight|check|test|stage-health|verify|migrate|deploy|post-check|github-release):' "$file" | tr -d ' :' | tr '\n' ' ')"
if [ "$order" != "preflight check test stage-health verify migrate deploy post-check github-release " ]; then echo "$file:job 順序必須是 preflight check test stage-health verify migrate deploy post-check github-release(目前:$order)" >&2; fail=1; fi

# preflight 是第一個 job:非 master 必須在這裡明確失敗(不能用 if 略過,否則整個 run 綠色空跑)
job_forbid preflight "以 if 略過(非 master 要明確失敗)" '^    if:'
job_need preflight "非 master 就失敗" 'GITHUB_REF" != "refs/heads/master"'
job_need preflight "非 master 要 exit 1" '^ +exit 1$'
# preflight
job_need preflight "跑 production-preflight.sh" 'sh scripts/production-preflight\.sh'
job_need preflight "取完整歷史與 tag" 'fetch-depth: 0'

# CI 已通過(以 PR head 查;ci.yml 在 pull_request 觸發,記的 head_sha 是 PR head)
job_need check "取合併 commit 的第二個 parent(PR head)" 'parents\[1\]\.sha'
job_need check "查 pull_request 事件的 ci.yml 成功 run" 'head_sha=\$head&event=pull_request&status=success'
job_forbid check "用合併 commit 的 SHA 查 CI" 'head_sha=\$SHA'
job_need test "CI 未通過時仍跑 CI 的退路" "needs\\.check\\.outputs\\.tested != 'true'"
job_need test "呼叫 ci.yml" 'uses: \./\.github/workflows/ci\.yml'

# stage 健康與 sha(在 migrate 之前,由 needs 鏈保證)
job_need stage-health "檢查 stage 的 health" 'check-health\.sh "\$url"'
job_need stage-health "stage 的 sha 與要部署的 commit 比對" 'bash scripts/stage-sha-check\.sh "\$STAGE_SHA" "\$GITHUB_SHA"'
job_need stage-health "取 stage 回應:先存變數(curl 失敗要直接失敗,不被 pipe 吞掉)" 'body="\$\(curl -fsS "\$url"\)"'
job_need stage-health "sha 取自該回應" 'printf .%s. "\$body" \| jq -r .\.sha'
job_need stage-health "取完整歷史(比對 commit 祖先關係)" 'fetch-depth: 0'
job_need stage-health "檢查的是 stage 的 origin" 'worker-origin\.sh staging'
job_forbid stage-health "stage 檢查指到 production" 'worker-origin\.sh production'

# verify:不碰機密
job_need verify "migration 閘門" 'node scripts/migration-gate\.ts'
job_need verify "測試" 'run: npm test'

# migrate:有狀態,不重試;打 production 的 D1
job_need migrate "套用 production migration" 'run: npx wrangler d1 migrations apply DB --env production --remote$'
if grep -E 'migrations apply' "$file" | grep -q 'retry-on-timeout'; then echo "$file:migrations apply 不得經過重試(有狀態,失敗要停下來由人判斷)" >&2; fail=1; fi
if [ "$(grep -c 'migrations apply' "$file")" -ne 1 ]; then echo "$file:migrations apply 只能出現一次(在 migrate job)" >&2; fail=1; fi

# deploy:重試只包這一步;打 production;正式版本號取 package.json
job_need deploy "部署經逾時重試且指定 production" 'sh scripts/retry-on-timeout\.sh npx wrangler deploy --env production '
job_need deploy "注入 APP_VERSION(package.json 的版本)" "require\\('\\./package\\.json'\\)\\.version"
job_need deploy "注入 APP_VERSION" '--var APP_VERSION:"\$version"'
job_need deploy "注入 GIT_SHA" '--var GIT_SHA:"\$GITHUB_SHA"'
if [ "$(grep -c 'retry-on-timeout\.sh' "$file")" -ne 1 ]; then echo "$file:retry-on-timeout.sh 只能用在 wrangler deploy 一處" >&2; fail=1; fi
if grep -E 'wrangler (deploy|d1)' "$file" | grep -vq -- '--env production'; then echo "$file:每個 wrangler deploy／d1 指令都必須帶 --env production" >&2; fail=1; fi
forbid "production 不用 stage 的 beta 版本算法" 'beta-version\.sh'

# post-check
job_need post-check "production 的 health" 'worker-origin\.sh production'
job_need post-check "health 檢查核對 sha" 'check-health\.sh .*--sha "\$GITHUB_SHA"'
job_need post-check "health 檢查核對版本" '--version "\$version"'

# Release
job_need github-release "建立 Release" 'gh release create'
job_need github-release "指定 commit" '--target "\$GITHUB_SHA"'
job_need github-release "說明取自 CHANGELOG" 'scripts/changelog-section\.sh'
job_need github-release "已存在就略過" 'gh release view'

# Cloudflare 憑證只在 migrate 與 deploy 兩個 job
for j in preflight check test stage-health verify post-check github-release; do
  job_forbid "$j" "Cloudflare 憑證(只有 migrate 與 deploy 可以拿到)" 'CLOUDFLARE_(API_TOKEN|ACCOUNT_ID)'
done
exit "$fail"
