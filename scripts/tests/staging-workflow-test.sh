#!/bin/sh
# scripts/check-staging-workflow.sh 的守門測試。每個 mutation 都要讓守門轉紅:sh scripts/tests/staging-workflow-test.sh
set -u
cd "$(dirname "$0")/../.."
fail=0
pass() { printf 'ok   %s\n' "$1"; }
bad() { printf 'FAIL %s\n' "$1"; fail=1; }
expect_ok() { name="$1"; shift; if "$@" >/dev/null 2>&1; then pass "$name"; else bad "$name(預期通過卻失敗)"; fi; }
expect_fail() { name="$1"; shift; if "$@" >/dev/null 2>&1; then bad "$name(預期失敗卻通過)"; else pass "$name"; fi; }
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
wf=".github/workflows/deploy-staging.yml"
check() { sh scripts/check-staging-workflow.sh "$1"; }
expect_ok "目前的 stage workflow 通過" check "$wf"
expect_fail "舊的 deploy.yml 已移除" test -e .github/workflows/deploy.yml

# sed 型 mutation:改完必須真的有差異,而且守門要轉紅。
mutate() {
  name="$1"; script="$2"; sed "$script" "$wf" > "$work/m.yml"
  if cmp -s "$wf" "$work/m.yml"; then bad "mutation 沒有改到任何東西:$name"; return; fi
  expect_fail "mutation:$name" check "$work/m.yml"
}
mutate "改成不在 master 觸發" 's/branches: \[master\]/branches: [develop]/'
mutate "加上 workflow_dispatch" 's/^on:/on:\
  workflow_dispatch:/'
mutate "加上 pull_request 觸發" 's/^on:/on:\
  pull_request:/'
mutate "拿掉 DEPLOY_ENABLED 開關" "s/vars\.DEPLOY_ENABLED == 'true'/true/"
mutate "paths-ignore 少一項(docs/**)" "/- 'docs\/\*\*'/d"
mutate "paths-ignore 少一項(**/*.md)" "/- '\*\*\/\*\.md'/d"
mutate "paths-ignore 多一項" "s/- 'docs\/\*\*'/- 'docs\/**'\\
      - 'src\/**'/"
mutate "拿掉 paths-ignore" '/paths-ignore:/d'
mutate "stage 出現 --env production" 's/wrangler deploy/wrangler deploy --env production/'
mutate "stage 建 Release" '$a\
          gh release create v1'
mutate "migration 排到部署之後" 's/wrangler d1 migrations apply DB --remote/wrangler deploy-x/'
mutate "migration 閘門被拿掉" '/node scripts\/migration-gate\.ts/d'
mutate "測試被拿掉" '/run: npm test/d'
mutate "deploy 不等 verify" 's/needs: verify/needs: []/'
mutate "migrations apply 被包進重試" 's/run: npx wrangler d1 migrations apply/run: sh scripts\/retry-on-timeout.sh npx wrangler d1 migrations apply/'
mutate "部署不經重試" 's/sh scripts\/retry-on-timeout\.sh npx wrangler deploy/npx wrangler deploy/'
mutate "不注入 APP_VERSION" 's/--var APP_VERSION:/--var X:/'
mutate "不注入 GIT_SHA" 's/--var GIT_SHA:/--var X:/'
mutate "版本不是 beta 算法" 's/beta-version\.sh HEAD/echo 1.0.0/'
mutate "checkout 沒取完整歷史" '/fetch-depth: 0/d'
mutate "checkout 沒取 tag" '/fetch-tags: true/d'
mutate "拿掉事後 health 檢查" '/check-health\.sh/d'
mutate "事後 health 不核對 sha" 's/--sha "\$GITHUB_SHA"/--sha ""/'
mutate "concurrency 會取消進行中的部署" 's/cancel-in-progress: false/cancel-in-progress: true/'
mutate "stage 與 production 共用 concurrency 組" 's/group: deploy-staging$/group: deploy-production/'
mutate "stage concurrency 組依 ref 分" 's/group: deploy-staging$/group: deploy-staging-${{ github.ref }}/'
mutate "權限放寬" 's/^permissions:$/permissions: write-all\
x:/'
# P1:checkout 不得指定 ref
mutate "deploy 的 checkout 指定 ref" 's/fetch-depth: 0/fetch-depth: 0\
          ref: refs\/heads\/other/'
mutate "verify 的 checkout 指定 ref" '/^  verify:/,/^  deploy:/s/- uses: actions\/checkout.*/&\
        with:\
          ref: v0.0.1/'
# P2:不容錯
mutate "job 加 continue-on-error" 's/^    timeout-minutes: 15/    timeout-minutes: 15\
    continue-on-error: true/'
mutate "step 加 continue-on-error" 's/^      - name: 測試/      - name: 測試\
        continue-on-error: true/'
mutate "測試吞掉失敗(|| true)" 's/run: npm test/run: npm test || true/'
mutate "migration 吞掉失敗(|| :)" 's/migrations apply DB --remote$/migrations apply DB --remote || :/'
mutate "部署吞掉失敗" 's/--var GIT_SHA:"\$GITHUB_SHA"$/--var GIT_SHA:"$GITHUB_SHA" || true/'
# P3:Cloudflare 憑證只在執行 wrangler 的 step
mutate "token 放在 job 層" 's/^    steps:/    env:\
      CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}\
    steps:/'
mutate "verify 的 job 層放 token" '/^  verify:/,/^  deploy:/s/^    steps:/    env:\
      CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}\
    steps:/'
mutate "migration 步驟沒有 token" '/name: 套用 migration/,/run: npx wrangler/{/CLOUDFLARE_API_TOKEN/d;}'
exit "$fail"
