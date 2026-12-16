#!/bin/sh
# 守住 stage 部署 workflow 的結構;CI 的 release-guards job 與本機都能跑。
# 用法:scripts/check-staging-workflow.sh [workflow 路徑]
set -eu
cd "$(dirname "$0")/.."
file="${1:-.github/workflows/deploy-staging.yml}"
. scripts/workflow-check-lib.sh
[ -f "$file" ] || { echo "找不到 $file" >&2; exit 1; }

hygiene_scan "$file"

need "只在 master 的 push 觸發" '^    branches: \[master\]$'
forbid "手動觸發(stage 只由合併觸發;重新部署同 commit 用 Re-run)" '^  workflow_dispatch:'
forbid "pull_request／schedule／workflow_run／workflow_call 觸發" '^  (pull_request|pull_request_target|schedule|workflow_run|workflow_call):'
# 只改文件的合併不部署:清單固定、不多不少(scripts/stage-sha-check.sh 依同一份判斷)
paths="$(awk '/^    paths-ignore:/ { on = 1; next } on && /^      - / { print; next } on { exit }' "$file" | tr -d ' ')"
expected="$(printf '%s\n' "-'**/*.md'" "-'docs/**'")"
if [ "$paths" != "$expected" ]; then echo "$file 的 paths-ignore 必須剛好是 '**/*.md' 與 'docs/**'(目前:$(printf '%s' "$paths" | tr '\n' ' '))" >&2; fail=1; fi
forbid "paths 白名單(只能用 paths-ignore)" '^    paths:'
need "DEPLOY_ENABLED 開關" "vars\\.DEPLOY_ENABLED == 'true'"
forbid "stage 不得動 production(--env production)" '(--env|-e) +production'
forbid "stage 不建 Release" 'gh release create'
forbid "stage 不得用 production 環境" 'environment: *production'
need "stage 自己的 concurrency 組(不與 production 共用,也不依 ref 或 run 分組)" '^  group: deploy-staging$'
need "不取消進行中的部署" '^  cancel-in-progress: false$'
need "最上層最小權限" '^permissions:$'
forbid "寬鬆權限" 'permissions: *write-all|contents: write'

has_job verify && has_job deploy || true
job_need deploy "等 verify 通過" '^    needs: verify$'
job_need verify "migration 閘門" 'node scripts/migration-gate\.ts'
job_need verify "測試" 'run: npm test'
job_need deploy "checkout 取完整歷史(算 tag 之後的次數)" 'fetch-depth: 0'
job_need deploy "checkout 取 tag" 'fetch-tags: true'
job_need deploy "stage 版本號由 beta-version.sh 算出" 'scripts/beta-version\.sh HEAD'
job_need deploy "套用 migration(遠端)" 'run: npx wrangler d1 migrations apply DB --remote$'
job_need deploy "部署注入 APP_VERSION" '--var APP_VERSION:'
job_need deploy "部署注入 GIT_SHA" '--var GIT_SHA:"\$GITHUB_SHA"'
job_need deploy "部署只有這一步對逾時重試" 'run: sh scripts/retry-on-timeout\.sh npx wrangler deploy '
job_need deploy "事後健康檢查核對 sha" 'check-health\.sh .*--sha "\$GITHUB_SHA"'

# migration 閘門先於測試;migration 先於部署;migration 不經重試
deploy_block="$(job_block deploy)"
mig_line="$(printf '%s\n' "$deploy_block" | grep -n 'migrations apply' | head -1 | cut -d: -f1 || true)"
dep_line="$(printf '%s\n' "$deploy_block" | grep -n 'wrangler deploy' | head -1 | cut -d: -f1 || true)"
if [ -z "$mig_line" ] || [ -z "$dep_line" ] || [ "$mig_line" -ge "$dep_line" ]; then echo "$file:migration 必須排在 wrangler deploy 之前" >&2; fail=1; fi
if grep -E 'migrations apply' "$file" | grep -q 'retry-on-timeout'; then echo "$file:migrations apply 不得經過重試(有狀態,失敗要停下來由人判斷)" >&2; fail=1; fi
if [ "$(grep -c 'retry-on-timeout\.sh' "$file")" -ne 1 ]; then echo "$file:retry-on-timeout.sh 只能用在 wrangler deploy 一處" >&2; fail=1; fi
verify_block="$(job_block verify)"
g="$(printf '%s\n' "$verify_block" | grep -n 'migration-gate' | head -1 | cut -d: -f1 || true)"
t="$(printf '%s\n' "$verify_block" | grep -n 'npm test' | head -1 | cut -d: -f1 || true)"
if [ -z "$g" ] || [ -z "$t" ] || [ "$g" -ge "$t" ]; then echo "$file:migration 閘門要排在測試之前" >&2; fail=1; fi
exit "$fail"
