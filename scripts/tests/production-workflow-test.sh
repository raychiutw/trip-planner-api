#!/bin/sh
# scripts/check-production-workflow.sh 的守門測試。每個 mutation 都要讓守門轉紅:sh scripts/tests/production-workflow-test.sh
set -u
cd "$(dirname "$0")/../.."
fail=0
pass() { printf 'ok   %s\n' "$1"; }
bad() { printf 'FAIL %s\n' "$1"; fail=1; }
expect_ok() { name="$1"; shift; if "$@" >/dev/null 2>&1; then pass "$name"; else bad "$name(預期通過卻失敗)"; fi; }
expect_fail() { name="$1"; shift; if "$@" >/dev/null 2>&1; then bad "$name(預期失敗卻通過)"; else pass "$name"; fi; }
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
wf=".github/workflows/deploy-production.yml"
check() { sh scripts/check-production-workflow.sh "$1"; }
expect_ok "目前的 production workflow 通過" check "$wf"
. scripts/tests/mutation-helper.sh
mutate() {
  name="$1"; script="$2"
  sed_mutation "mutation:$name" "$script" "$wf" "$work/m.yml" || return 0
  # mutation 本身必須是合法 YAML,否則守門是因為「讀不懂」而紅,不是因為抓到那個違反
  ruby -rpsych -e 'Psych.parse_stream(File.read(ARGV[0]))' "$work/m.yml" 2>/dev/null || { bad "mutation 產生不合法 YAML:$name"; return 0; }
  expect_fail "mutation:$name" check "$work/m.yml"
}
# 觸發
mutate "加上 push 觸發" 's/^  workflow_dispatch:/  push:\
  workflow_dispatch:/'
mutate "加上 schedule 觸發" 's/^  workflow_dispatch:/  schedule:\
  workflow_dispatch:/'
mutate "加上 workflow_call 觸發" 's/^  workflow_dispatch:/  workflow_call:\
  workflow_dispatch:/'
mutate "拿掉手動觸發" 's/^  workflow_dispatch:/  workflow_x:/'
# 限 master
# 非 master 的 dispatch 要在第一個 job 明確失敗(不能整個 run 綠色空跑)
mutate "preflight 拿掉非 master 就失敗的檢查" 's/if \[ "\$GITHUB_REF" != "refs\/heads\/master" \]/if false/'
mutate "preflight 改成 if 略過(非 master 會綠色空跑)" 's/^  preflight:/  preflight:\
    if: ${{ github.ref == '"'"'refs\/heads\/master'"'"' }}/'
mutate "preflight 的非 master 檢查沒有 exit 1" '/^  preflight:/,/^  check:/{s/exit 1$/true/;}'
mutate "migrate 拿掉 master 限制" "/^  migrate:/,/^  deploy:/s/github\.ref == 'refs\/heads\/master'/true/"
mutate "deploy 拿掉 master 限制" "/^  deploy:/,/^  post-check:/s/github\.ref == 'refs\/heads\/master'/true/"
mutate "release 拿掉 master 限制" "/^  github-release:/,\$s/github\.ref == 'refs\/heads\/master'/true/"
# environment
mutate "migrate 拿掉 environment" '/^  migrate:/,/^  deploy:/{/environment: production/d;}'
mutate "deploy 拿掉 environment" '/^  deploy:/,/^  post-check:/{/environment: production/d;}'
mutate "environment 加入 reviewers" 's/environment: production/environment: production\
    reviewers: [someone]/'
# 順序
mutate "migrate 不等 verify" '/^  migrate:/,/^  deploy:/s/needs: \[verify\]/needs: []/'
mutate "verify 不等 stage-health" '/^  verify:/,/^  migrate:/s/needs: \[stage-health\]/needs: []/'
mutate "stage-health 不等 check" '/^  stage-health:/,/^  verify:/s/needs: \[check, test\]/needs: []/'
mutate "deploy 不等 migrate" '/^  deploy:/,/^  post-check:/s/needs: \[migrate\]/needs: []/'
mutate "migrate 排到 deploy 之後(deploy 先、migrate 等 deploy)" '/^  migrate:/,/^  deploy:/s/needs: \[verify\]/needs: [deploy]/'
mutate "post-check 不等 deploy" '/^  post-check:/,/^  github-release:/s/needs: \[deploy\]/needs: []/'
mutate "release 不等 post-check" '/^  github-release:/,$s/needs: \[post-check\]/needs: []/'
mutate "verify 不等 preflight 的檢查(拿掉 preflight)" '/production-preflight\.sh/d'
# 重試範圍
mutate "migrations apply 被包進重試" 's/^          npx wrangler d1 migrations apply/          sh scripts\/retry-on-timeout.sh npx wrangler d1 migrations apply/'
mutate "部署不經重試" 's/sh scripts\/retry-on-timeout\.sh npx wrangler deploy/npx wrangler deploy/'
mutate "verify 也套用重試" 's/run: npm test/run: sh scripts\/retry-on-timeout.sh npm test/'
# 目標環境
mutate "migration 打到 stage(拿掉 --env production)" 's/migrations apply DB --env production --remote/migrations apply DB --remote/'
mutate "部署打到 stage(拿掉 --env production)" 's/wrangler deploy --env production/wrangler deploy/'
mutate "改用 beta 版本號" 's/package\.json/x.json/'
mutate "混進 beta 版本算法" 's/APP_VERSION:"\$version"/APP_VERSION:"$(sh scripts\/beta-version.sh HEAD)"/'
mutate "不注入 GIT_SHA" 's/--var GIT_SHA:/--var X:/'
# stage 健康與 sha
mutate "stage-sha-check 拿 要部署的 sha 當 stage sha" 's/stage-sha-check\.sh "\$STAGE_SHA"/stage-sha-check.sh "$GITHUB_SHA"/'
mutate "拿掉 stage sha 與要部署 commit 的比對" '/stage-sha-check\.sh/d'
mutate "stage-health 沒檢查 stage health" '/^  stage-health:/,/^  verify:/{/check-health\.sh "\$url"/d;}'
# 事後檢查與 Release
mutate "拿掉 post-check 的 health" '/^  post-check:/,/^  github-release:/{/check-health\.sh/d;}'
mutate "post-check 不核對 sha" '/^  post-check:/,/^  github-release:/s/--sha "\$GITHUB_SHA"/--sha ""/'
mutate "拿掉 Release" 's/gh release create/echo skip/'
mutate "Release 不指定 commit" 's/ --target "\$GITHUB_SHA"//'
mutate "Release 說明不取自 CHANGELOG" 's/changelog-section\.sh/echo/'
# CI 已過
mutate "CI 查詢改回用合併 commit 的 SHA" 's/head_sha=\$head/head_sha=$SHA/g'
mutate "CI 查詢沒限定 pull_request 事件" 's/&event=pull_request//g'
mutate "不取合併 commit 的第二個 parent" 's/parents\[1\]\.sha/parents[0].sha/'
mutate "CI 未通過時不再重跑(拿掉退路)" "s/needs\.check\.outputs\.tested != 'true'/false/"
mutate "test 不呼叫 ci.yml" 's/uses: \.\/\.github\/workflows\/ci\.yml/uses: .\/.github\/workflows\/x.yml/'
mutate "test 沒有給 ci.yml 需要的權限(整個部署會無法啟動)" '/^  test:/,/^  stage-health:/{/actions: read/d;}'
mutate "test 給的權限比 ci.yml 需要的多" '/^  test:/,/^  stage-health:/s/actions: read/actions: write/'
# 機密只在 migrate 與 deploy
mutate "verify 也拿到 Cloudflare token" '/^  verify:/,/^  migrate:/s/^    steps:/    env:\
      CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}\
    steps:/'
# 並行與權限
mutate "concurrency 會取消進行中的部署" 's/cancel-in-progress: false/cancel-in-progress: true/'
mutate "production 與 stage 共用 concurrency 組" 's/group: deploy-production$/group: deploy-staging/'
mutate "production concurrency 組依 ref 分(各 run 互不排隊)" 's/group: deploy-production$/group: deploy-production-${{ github.run_id }}/'
mutate "拿掉 concurrency" '/^concurrency:/,/cancel-in-progress/d'
mutate "權限放寬" 's/^permissions:$/permissions: write-all\
x:/'
# P1:所有 job 的 checkout 都不得指定 ref(一律 github.sha,Re-run 才會跑同一個 commit)
mutate "preflight 的 checkout 指定 ref" 's/fetch-depth: 0/fetch-depth: 0\
          ref: refs\/heads\/other/'
mutate "verify 的 checkout 指定 ref" '/^  verify:/,/^  migrate:/s/- uses: actions\/checkout.*/&\
        with:\
          ref: ${{ inputs.ref }}/'
mutate "deploy 的 checkout 指定 ref" '/^  deploy:/,/^  post-check:/s/- uses: actions\/checkout.*/&\
        with:\
          ref: v0.0.1/'
# P2:不容錯
mutate "job 加 continue-on-error" 's/^    timeout-minutes: 15/    timeout-minutes: 15\
    continue-on-error: true/'
mutate "migrate 加 continue-on-error" '/^  migrate:/,/^  deploy:/s/^    timeout-minutes: 10/    timeout-minutes: 10\
    continue-on-error: true/'
mutate "step 加 continue-on-error" 's/^      - name: 測試/      - name: 測試\
        continue-on-error: true/'
mutate "測試吞掉失敗(|| true)" 's/run: npm test/run: npm test || true/'
mutate "migration 吞掉失敗(|| :)" 's/--env production --remote$/--env production --remote || :/'
mutate "部署吞掉失敗(|| true)" 's/--var GIT_SHA:"\$GITHUB_SHA"$/--var GIT_SHA:"$GITHUB_SHA" || true/'
mutate "stage health 的 curl 吞掉失敗" 's/curl -fsS "\$url"/curl -s "$url" || true/'
mutate "stage health 的 curl 拿掉 -f" 's/curl -fsS "\$url"/curl -sS "$url"/'
mutate "stage-health 取 sha 改成 pipe(curl 失敗被吞)" 's/body="\$(curl -fsS "\$url")"/body="$(echo "{}")"/'
# P3:Cloudflare 憑證只給執行 wrangler 的那一步(step 層),不放 job 層
mutate "verify job 層放 Cloudflare token" '/^  verify:/,/^  migrate:/s/^    steps:/    env:\
      CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}\
    steps:/'
mutate "migrate 的 token 改放 job 層" '/^  migrate:/,/^  deploy:/{s/^    steps:/    env:\
      CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}\
    steps:/;}'
mutate "deploy 的 token 改放 job 層" '/^  deploy:/,/^  post-check:/{s/^    steps:/    env:\
      CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}\
    steps:/;}'
mutate "migrate 的 wrangler 步驟沒有 token" '/^  migrate:/,/^  deploy:/{/CLOUDFLARE_API_TOKEN/d;}'
mutate "npm ci 那步拿到 token" '/^  migrate:/,/^  deploy:/s/^      - run: npm ci/      - run: npm ci\
        env:\
          CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}/'
# 反向:stage workflow 不能被 production 守門誤判通過
expect_fail "stage workflow 不是 production workflow" check .github/workflows/deploy-staging.yml
# 共用結構式守門(scripts/workflow-guards.rb)的 mutation
# 必要指令只認實際會執行的指令(--print-commands),且關鍵步驟不能被 if 跳過(#1396)。
mutate "stage-sha-check 只剩行尾註解" 's/^          bash scripts\/stage-sha-check\.sh "\$STAGE_SHA" "\$GITHUB_SHA"$/          true # bash scripts\/stage-sha-check.sh "$STAGE_SHA" "$GITHUB_SHA"/'
mutate "migration 只剩行尾註解" 's/^          npx wrangler d1 migrations apply DB --env production --remote$/          true # npx wrangler d1 migrations apply DB --env production --remote/'
mutate "stage-sha-check 步驟加 if: false" 's/^      - name: stage 跑的就是要部署的 commit$/&\
        if: false/'
mutate "migration 步驟加 if: false" 's/^      - name: 套用 migration$/&\
        if: false/'
mutate "migrate job 的 if 改成 false" "s/^    if: .*needs.verify.result == 'success' }}\$/    if: false/"
mutate "verify 的 if 少了 !cancelled()(test 略過時整條會綠色空跑)" "s/!cancelled() \&\& \(.*needs.stage-health.result\)/\1/"
mutate "deploy 的 if 沒看 migrate 結果" "s/ \&\& needs.migrate.result == 'success'//"

guard_only() { ruby scripts/workflow-guards.rb "$1" --group deploy-production --tolerated scripts/workflow-tolerated/production.tsv --allowed-if scripts/workflow-tolerated/production-if.tsv; }
. scripts/tests/workflow-guard-mutations.sh
workflow_guard_mutations
exit "$fail"
