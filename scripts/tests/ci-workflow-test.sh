#!/bin/sh
# scripts/check-ci-workflow.sh 的守門測試。每個 mutation 都要讓守門轉紅:sh scripts/tests/ci-workflow-test.sh
set -u
cd "$(dirname "$0")/../.."
fail=0
pass() { printf 'ok   %s\n' "$1"; }
bad() { printf 'FAIL %s\n' "$1"; fail=1; }
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
wf=".github/workflows/ci.yml"
check() { sh scripts/check-ci-workflow.sh "$1" >/dev/null 2>&1; }
if check "$wf"; then pass "目前的 CI workflow 通過"; else bad "目前的 CI workflow 通過(預期通過卻失敗)"; fi
. scripts/tests/mutation-helper.sh
mutate() {
  name="$1"; script="$2"
  sed_mutation "mutation:$name" "$script" "$wf" "$work/m.yml" || return 0
  ruby -rpsych -e 'Psych.parse_stream(File.read(ARGV[0]))' "$work/m.yml" 2>/dev/null || { bad "mutation 產生不合法 YAML:$name"; return 0; }
  if check "$work/m.yml"; then bad "mutation:$name(預期失敗卻通過)"; else pass "mutation:$name"; fi
}
# 觸發
mutate "PR 加上路徑過濾(必要檢查會停在 pending)" "s/^  pull_request:/  pull_request:\\
    paths-ignore: ['**\/*.md']/"
mutate "不再由 master 的 push 觸發" 's/branches: \[master\]/branches: [develop]/'
mutate "拿掉 workflow_call(production 無法重跑 CI)" '/^  workflow_call:/d'
# 必要檢查的名稱
mutate "ci job 改名" 's/^  ci:$/  ci2:/'
mutate "release-guards job 改名" 's/^  release-guards:$/  guards:/'
mutate "ci job 另設顯示名稱" 's/^  ci:$/  ci:\
    name: 測試/'
mutate "整個 ci job 加 if" 's/^  ci:$/  ci:\
    if: false/'
mutate "dependency-review 不在 PR 跑" "s/^    if: github.event_name == 'pull_request'\$/    if: false/"
# 略過的條件
mutate "PR 也判斷略過" "s/^        if: github.event_name == 'push'\$/        if: always()/"
mutate "判斷改成固定值" 's/^        run: sh scripts\/verified-tree\.sh$/        run: echo "verified=true" >> "$GITHUB_OUTPUT"/'
mutate "判斷步驟改了 id(條件永遠讀到空值)" 's/^        id: verified$/        id: other/'
mutate "判斷步驟沒有 token" '/GH_TOKEN/d'
mutate "略過條件反過來" "s/steps.verified.outputs.verified != 'true'/steps.verified.outputs.verified == 'true'/"
mutate "略過條件寬鬆(不是 false 就略過)" "s/steps.verified.outputs.verified != 'true'/steps.verified.outputs.verified == 'false'/"
mutate "測試步驟永遠略過" "/^      - run: npm test/,/if:/s/if: .*/if: false/"
# 驗證內容與紀錄
mutate "拿掉測試" 's/run: npm test$/run: echo skip/'
mutate "拿掉漏洞檢查" 's/run: npm audit .*/run: echo skip/'
mutate "拿掉型別檢查" 's/run: npm run typecheck$/run: echo skip/'
mutate "拿掉分帳核心的型別檢查" 's/run: npm run typecheck:split-core$/run: echo skip/'
mutate "測試吞掉失敗" 's/run: npm test$/run: npm test || true/'
mutate "測試步驟容錯" 's/^      - run: npm test$/      - run: npm test\
        continue-on-error: true/'
mutate "ci job 容錯" 's/^  ci:$/  ci:\
    continue-on-error: true/'
mutate "拿掉守門腳本" '/check-production-workflow\.sh/d'
mutate "拿掉 CI 自己的守門" '/check-ci-workflow\.sh/d'
mutate "拿掉腳本測試" '/bash "\$t"/d'
mutate "push 也留下紀錄" "/^      - name: 記下測過的 tree/,/run:/s/if: .*/if: always()/"
mutate "紀錄不是 checkout 的 tree" "s/HEAD^{tree}/HEAD^2^{tree}/"
mutate "紀錄的名稱不含 tree" 's/name: ci-tree-.*/name: ci-tree/'
mutate "紀錄上傳失敗會擋 PR" '/continue-on-error: true/d'
# 權限
mutate "job 權限放寬" 's/actions: read/actions: write/'
mutate "job 缺 actions: read" '/actions: read/d'
# 驗證不能換成空跑:shell、defaults、env、checkout 的內容與 dependency-review 都固定
mutate "測試步驟換 shell" 's/^      - run: npm test$/&\
        shell: "true {0}"/'
mutate "workflow 層 defaults 換 shell" 's/^permissions:$/defaults:\
  run:\
    shell: "true {0}"\
permissions:/'
mutate "job 層 defaults 換 shell" 's/^  ci:$/&\
    defaults:\
      run:\
        shell: "true {0}"/'
mutate "job 層 env" 's/^  ci:$/&\
    env:\
      BASH_ENV: x/'
mutate "release-guards 的 checkout 指定 ref" 's/^          fetch-depth: 0$/&\
          ref: master/'
mutate "ci 的 checkout 指定 ref" '/^  ci:/,/^  release-guards:/s/^      - uses: actions\/checkout.*/&\
        with:\
          ref: master/'
mutate "dependency-review 的審查步驟略過" 's/^      - uses: actions\/dependency-review-action.*/&\
        if: false/'
mutate "dependency-review 放寬嚴重度" 's/fail-on-severity: high/fail-on-severity: critical/'
mutate "驗證步驟之間插入別的 action" "s/^      - run: npm test\$/      - uses: x\/y@v1\\
        if: steps.verified.outputs.verified != 'true'\\
&/"
mutate "Node 版本與部署不同" 's/node-version: 26/node-version: 20/'
mutate "換成別的 runner" 's/runs-on: ubuntu-latest/runs-on: self-hosted/'
mutate "最上層權限放寬" '/^permissions:/,/^jobs:/s/contents: read/contents: write/'
# 紀錄必須在全部檢查之後:在語法樹上把 npm test 移到最後
rm -f "$work/m.yml"
if ! ruby -ryaml -e 'd=YAML.safe_load(File.read(ARGV[0])); s=d["jobs"]["ci"]["steps"]; s.push(s.delete_at(s.index{|x| x["run"]=="npm test"})); File.write(ARGV[1], YAML.dump(d))' "$wf" "$work/m.yml"; then bad "mutation:測試之前就留下紀錄(mutation 沒有改到東西)"
elif check "$work/m.yml"; then bad "mutation:測試之前就留下紀錄(預期失敗卻通過)"; else pass "mutation:測試之前就留下紀錄"; fi
# 反向:同一份檔經 YAML 重新輸出(格式不同、內容相同)仍要通過,證明上面不是因為格式而紅
ruby -ryaml -e 'd=YAML.safe_load(File.read(ARGV[0])); File.write(ARGV[1], YAML.dump(d))' "$wf" "$work/m.yml"
if check "$work/m.yml"; then pass "重新輸出的相同內容通過"; else bad "重新輸出的相同內容通過(預期通過卻失敗)"; fi
exit "$fail"
