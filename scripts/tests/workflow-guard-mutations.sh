#!/bin/sh
# 共用結構式守門 scripts/workflow-guards.rb 的 mutation。結構來自 purrdr.ios 543036b4 的 workflow-guard-mutations.sh,
# 錨點改成 stage／production 兩支 workflow 通用的(verify job 的 `- name: 測試` 與 `run: npm test`,憑證步驟的 `: "${CLOUDFLARE_API_TOKEN:?…`)。
# 載入前要先有 mutate、bad、work、wf,並載入 scripts/tests/mutation-helper.sh(sed_mutation、expect_ok、expect_fail)。
# 案例的 check 是兩層守門都跑,guard_only 只跑 workflow-guards.rb;呼叫端最後要執行 run_queued_cases。

# 先以 sed 改成 m.yml,再整份改成 4 格縮排(Psych 重新輸出),驗證守門不依賴縮排風格。
reindent() { ruby -ryaml -e 'puts YAML.dump(YAML.safe_load(File.read(ARGV[0])), indentation: 4)' "$1" > "$2"; }
mutate_reindented() { name="$1"; script="$2"; sed_mutation "mutation(4 格縮排):$name" "$script" "$wf" "$work/pre.yml" || return 0; reindent "$work/pre.yml" "$work/m4.yml"; expect_fail "mutation(4 格縮排):$name" guard_only "$work/m4.yml"; }
# 只跑 workflow-guards.rb(不經 check 腳本),確保是那條規則本身擋下,不是別的檢查順帶紅燈。
mutate_guard() { name="$1"; script="$2"; sed_mutation "mutation(只跑守門):$name" "$script" "$wf" "$work/mg.yml" || return 0; expect_fail "mutation(只跑守門):$name" guard_only "$work/mg.yml"; }
# 在 verify 的 npm test 步驟改成區塊再多一行 shell
inject_run() { printf 's@^        run: npm test$@        run: |\\\n          npm test\\\n          %s@' "$1"; }

workflow_guard_mutations() {
  reindent "$wf" "$work/base4.yml"
  expect_ok "整份改成 4 格縮排,守門仍判斷為通過" guard_only "$work/base4.yml"

  # 1. 鎖 commit(block 與 flow 寫法、git 切換的各種動詞;帶 with 的 checkout 在原 with 加,沒有的新增 with)
  mutate "checkout 指定 ref(block)" '/fetch-depth: 0/a\
          ref: other'
  # flow 寫法與 block 寫法在語法樹上等價(用 perl 整段改寫,sed 逐行改不了多行區塊)
  perl -0pe 's/(uses: actions\/checkout[^\n]*\n)        with:\n          fetch-depth: 0\n(          fetch-tags: true\n)?/$1        with: { fetch-depth: 0, ref: other }\n/g' "$wf" > "$work/flow.yml"
  if cmp -s "$wf" "$work/flow.yml"; then bad "mutation:checkout 指定 ref(flow)沒有改到東西"; else expect_fail "mutation:checkout 指定 ref(flow,語法樹等價)" check "$work/flow.yml"; fi
  mutate "checkout 指定 repository" '/fetch-depth: 0/a\
          repository: other/repo'
  mutate "步驟裡 git checkout" "$(inject_run 'git checkout origin/other')"
  mutate "步驟裡 git switch" "$(inject_run 'git switch other')"
  mutate "步驟裡 git reset" "$(inject_run 'git reset --hard origin/other')"
  mutate "git -C . checkout" "$(inject_run 'git -C . checkout main')"
  mutate "git -c a=b switch" "$(inject_run 'git -c a=b switch x')"
  mutate "git --git-dir=.git reset" "$(inject_run 'git --git-dir=.git reset --hard')"
  mutate "git --git-dir .git --work-tree . checkout" "$(inject_run 'git --git-dir .git --work-tree . checkout x')"
  mutate "git restore --source" "$(inject_run 'git restore --source=HEAD~1 .')"
  mutate "git -C . restore --source 分開寫" "$(inject_run 'git -C . restore --source HEAD~1 .')"
  mutate "管線後面的 git -C checkout" "$(inject_run 'true \&\& git -C . checkout main')"

  # with 必須是 mapping:運算式字串會讓 ref 檢查看不見,不論哪種步驟一律擋。
  mutate_guard "其他步驟的 with 是字串" 's/^      - name: 測試$/&\
        with: "x"/'
  mutate_guard "其他步驟的 with 是運算式字串" 's/^      - name: 測試$/&\
        with: ${{ fromJSON(vars.W) }}/'
  ruby -ryaml -e 'doc = YAML.safe_load(File.read(ARGV[0])); doc["jobs"].each_value { |j| (j["steps"] || []).each { |s| s["with"] = "${{ fromJSON(vars.W) }}" if s["uses"].to_s.start_with?("actions/checkout") } }; puts YAML.dump(doc)' "$wf" > "$work/with-expr.yml"
  expect_fail "mutation(語法樹):checkout 的 with 是運算式字串(藏 ref)" guard_only "$work/with-expr.yml"

  # shell:步驟層與任何層級的 defaults.run.shell 只能是字面 bash
  sed_mutation "步驟 shell: bash" 's/^      - name: 測試$/&\
        shell: bash/' "$wf" "$work/shell-bash.yml"
  expect_ok "對照:步驟 shell: bash 是允許的寫法" guard_only "$work/shell-bash.yml"
  mutate "步驟 shell: bash +e {0}" 's/^      - name: 測試$/&\
        shell: bash +e {0}/'
  mutate "步驟 shell: sh" 's/^      - name: 測試$/&\
        shell: sh/'
  mutate "workflow 層 defaults.run.shell: bash +e {0}" 's/^permissions:$/defaults:\
  run:\
    shell: bash +e {0}\
permissions:/'
  mutate "job 層 defaults.run.shell: bash +e {0}" 's/^    timeout-minutes: 15$/&\
    defaults:\
      run:\
        shell: bash +e {0}/'
  mutate "workflow 層 defaults.run.shell: sh" 's/^permissions:$/defaults:\
  run:\
    shell: sh\
permissions:/'

  mutate_reindented "checkout 指定 ref(block)" '/fetch-depth: 0/a\
          ref: other'

  # 2. 不容錯
  mutate "步驟 continue-on-error: true" 's/^      - name: 測試$/&\
        continue-on-error: true/'
  mutate "continue-on-error: false 也不行(任何值)" 's/^      - name: 測試$/&\
        continue-on-error: false/'
  mutate "continue-on-error 用運算式" 's/^      - name: 測試$/&\
        continue-on-error: ${{ true }}/'
  mutate "continue-on-error 寫成字串" "s/^      - name: 測試\$/&\\
        continue-on-error: 'true'/"
  mutate "job 層 continue-on-error" 's/^    timeout-minutes: 15$/&\
    continue-on-error: true/'
  mutate "|| true" 's/run: npm test$/run: npm test || true/'
  mutate "|| :" "$(inject_run 'false || :')"
  mutate "|| exit 0" 's/run: npm test$/run: npm test || exit 0/'
  mutate "|| echo ignore" 's/run: npm test$/run: npm test || echo ignore/'
  mutate "|| /bin/true" 's/run: npm test$/run: npm test || \/bin\/true/'
  mutate "set +e" "$(inject_run 'set +e')"
  mutate "set +eu" "$(inject_run 'set +eu')"
  mutate "set -e +e" "$(inject_run 'set -e +e')"
  mutate "set -eu +e -o pipefail" "$(inject_run 'set -eu +e -o pipefail')"
  mutate "set -u +x" "$(inject_run 'set -u +x')"
  mutate "set - e(非常規寫法)" "$(inject_run 'set - e')"
  mutate "set +o errexit" "$(inject_run 'set +o errexit')"
  mutate "set +e 接在 then 後面" "$(inject_run 'if true; then set +e; fi')"
  mutate "set +e 接在 && 後面" "$(inject_run 'true \&\& set +e')"
  mutate "檔尾多一份 YAML 文件" '$a\
---\
name: extra'
  mutate "檔頭前多一份 YAML 文件" '1i\
name: extra\
---'
  mutate "; true 收尾" 's/run: npm test$/run: npm test; true/'
  mutate "|| 不在允許清單(沒登記的 ||)" 's/run: npm test$/run: npm test || echo probe/'
  mutate_reindented "|| echo ignore" 's/run: npm test$/run: npm test || echo ignore/'

  # 3. 機密只在步驟層 env 的值
  mutate "機密放在 job 層 env" 's/^    steps:$/    env:\
      LEAK: ${{ secrets.LEAK }}\
    steps:/'
  mutate "機密放在 workflow 層 env" 's/^permissions:$/env:\
  LEAK: ${{ secrets.LEAK }}\
permissions:/'
  mutate "機密放進沒用到它的步驟 env" 's/^      - name: 測試$/&\
        env:\
          UNUSED_SECRET: ${{ secrets.LEAK }}/'
  mutate "機密用 bracket 寫法" 's/\${{ secrets\.CLOUDFLARE_API_TOKEN }}/${{ secrets["CLOUDFLARE_API_TOKEN"] }}/'
  mutate "機密包在函式裡" 's/\${{ secrets\.CLOUDFLARE_API_TOKEN }}/${{ toJSON(secrets) }}/'
  mutate "機密串接其他字" 's/\${{ secrets\.CLOUDFLARE_API_TOKEN }}/x${{ secrets.CLOUDFLARE_API_TOKEN }}/'
  mutate "機密出現在 run 內文" 's/run: npm test$/run: echo ${{ secrets.LEAK }}/'
  mutate "機密放在 with" 's/^      - name: 測試$/&\
        with:\
          token: ${{ secrets.LEAK }}/'
  mutate "機密放在 job 的 if" 's/^    timeout-minutes: 15$/&\
    if: ${{ secrets.LEAK != "" }}/'
  mutate "步驟的 run 沒有用到它的機密(拿掉 :? 檢查)" '/CLOUDFLARE_API_TOKEN:?/d'
  mutate "secrets: inherit" 's/^    needs: \[check\]$/&\
    secrets: inherit/;s/^    needs: verify$/&\
    secrets: inherit/'
  mutate_reindented "機密放在 job 層 env" 's/^    steps:$/    env:\
      LEAK: ${{ secrets.LEAK }}\
    steps:/'

  # 機密只能在宣告它的那一步用:衍生變數在沒宣告的步驟、或寫進 GITHUB_ENV／GITHUB_OUTPUT 都擋(只跑守門)。
  mutate_guard "未宣告機密的步驟用機密衍生變數" 's/run: npm test$/run: echo "$CLOUDFLARE_API_TOKEN"/'
  mutate_guard "宣告機密的那一步把它寫進 GITHUB_ENV" '/: "\${CLOUDFLARE_API_TOKEN:?/a\
          echo "KEY=$CLOUDFLARE_API_TOKEN" >> "$GITHUB_ENV"'
  mutate_guard "宣告機密的那一步把它寫進 GITHUB_OUTPUT" '/: "\${CLOUDFLARE_API_TOKEN:?/a\
          echo "key=${CLOUDFLARE_API_TOKEN}" >> "$GITHUB_OUTPUT"'
  mutate_guard "heredoc 把機密寫進 GITHUB_ENV(跨行)" '/: "\${CLOUDFLARE_API_TOKEN:?/a\
          cat >> "$GITHUB_ENV" <<EOF\
          KEY=$CLOUDFLARE_API_TOKEN\
          EOF'
  mutate_guard "機密步驟提到 GITHUB_STEP_SUMMARY" '/: "\${CLOUDFLARE_API_TOKEN:?/a\
          echo hi >> "$GITHUB_STEP_SUMMARY"'
  mutate_guard "機密步驟提到 GITHUB_STATE" '/: "\${CLOUDFLARE_API_TOKEN:?/a\
          echo hi >> "$GITHUB_STATE"'

  # 5. 步驟與 job 的 if 只有允許清單放行。只跑守門,確保是 if 規則本身擋下。
  # 步驟原本就有 if 時先刪掉再加,否則會變成重複的 key、解析時由原本的值勝出。
  drop_if='/^      - name: 測試$/,/^        run:/{/^        if:/d;}'
  mutate_guard "關鍵步驟加 if: false" "$drop_if"'
    s/^      - name: 測試$/&\
        if: false/'
  mutate_guard '關鍵步驟加 if: 運算式 false' "$drop_if"'
    s/^      - name: 測試$/&\
        if: ${{ false }}/'
  mutate_guard "關鍵步驟加 if: 任何條件" "$drop_if
    s/^      - name: 測試\$/&\\
        if: github.event_name != 'x'/"
  mutate_guard "job 層加 if: false" 's/^    timeout-minutes: 15$/&\
    if: false/'
  mutate_guard "憑證步驟(migration／部署)加 if: false" 's/^      - name: 套用 migration$/&\
        if: false/'
  mutate_reindented "關鍵步驟加 if: false" "$drop_if"'
    s/^      - name: 測試$/&\
        if: false/'

  # 6. 必要指令只認「實際會執行的指令」:行尾註解不算,引號內與 $#、${#x} 的 # 不是註解。
  sed_mutation "引號內含 # 的合法指令" 's@^        run: npm test$@        run: |\
          echo "a # b" $# ${#PATH} '"'x # y'"'\
          npm test@' "$wf" "$work/q.yml"
  expect_ok "引號內含 # 與 \$#、\${#x} 的合法指令仍算數" check "$work/q.yml"
  ruby scripts/workflow-guards.rb "$work/q.yml" --print-commands > "$work/q.out"
  expect_ok "--print-commands 保留引號內的 # 與 \$#、\${#x}" grep -qF "echo \"a # b\" \$# \${#PATH} 'x # y'"  "$work/q.out"
  sed_mutation "行尾註解" 's/run: npm test$/run: npm test # 說明/' "$wf" "$work/c.yml"
  ruby scripts/workflow-guards.rb "$work/c.yml" --print-commands > "$work/c.out"
  expect_fail "--print-commands 去掉行尾註解" grep -q "# 說明" "$work/c.out"

  # 4. concurrency
  mutate "job 層另設 concurrency" 's/^    timeout-minutes: 15$/&\
    concurrency: other/'
  mutate "cancel-in-progress 改 true" 's/cancel-in-progress: false/cancel-in-progress: true/'
  mutate "cancel-in-progress 改成運算式" 's/cancel-in-progress: false/cancel-in-progress: ${{ false }}/'
  mutate "拿掉 concurrency" '/^concurrency:/,/^  cancel-in-progress/d'
  mutate "concurrency group 改名" 's/^  group: deploy-.*/  group: deploy/'
}
