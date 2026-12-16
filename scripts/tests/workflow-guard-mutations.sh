#!/bin/sh
# 共用結構式守門 scripts/workflow-guards.rb 的 mutation(來源:purrdr.ios 的 workflow-guard-mutations.sh,改成 stage／production 兩支 workflow 通用的錨點)。
# 載入前要先有 mutate、expect_ok、expect_fail、work、wf,並定義 guard_only <檔案>(只跑 workflow-guards.rb)。
# run 的注入用「把測試步驟的單行 run 改成區塊再加一行」:兩支 workflow 的 verify 都有 `run: npm test`。

reindent() { ruby -ryaml -e 'puts YAML.dump(YAML.safe_load(File.read(ARGV[0])), indentation: 4)' "$1" > "$2"; }
mutate_reindented() { name="$1"; script="$2"; sed "$script" "$wf" > "$work/pre.yml"; reindent "$work/pre.yml" "$work/m4.yml"; expect_fail "mutation(4 格縮排):$name" guard_only "$work/m4.yml"; }
# 在 verify 的「npm test」步驟後面多一行 shell
# 以語法樹改(再輸出):不碰文字,守門是語法樹層級的。ruby 片段拿到 doc。
mutate_ast() { name="$1"; code="$2"; ruby -ryaml -e 'doc = YAML.safe_load(File.read(ARGV[0])); eval(ARGV[1]); puts YAML.dump(doc)' "$wf" "$code" > "$work/ast.yml"; expect_fail "mutation(語法樹):$name" guard_only "$work/ast.yml"; }
inject_run() { printf 's/^        run: npm test$/        run: |\\\n          npm test\\\n          %s/' "$1"; }

workflow_guard_mutations() {
  reindent "$wf" "$work/base4.yml"
  expect_ok "整份改成 4 格縮排,守門仍判斷為通過" guard_only "$work/base4.yml"

  # 1. 鎖 commit(block 與 flow 寫法、git 切換的各種動詞)
  mutate "checkout 指定 ref(block)" '/fetch-depth: 0/a\
          ref: other'
  mutate_ast "checkout 指定 ref(flow 寫法由解析器等價處理)" 'doc["jobs"].each_value { |j| j["steps"].each { |s| s["with"] = { "ref" => "other" } if s["uses"].to_s.start_with?("actions/checkout") } }'
  mutate "checkout 指定 repository" '/fetch-depth: 0/a\
          repository: other/repo'
  mutate_ast "checkout 的 with 是運算式字串" 'doc["jobs"].each_value { |j| j["steps"].each { |s| s["with"] = "${{ fromJSON(vars.W) }}" if s["uses"].to_s.start_with?("actions/checkout") } }'
  mutate "步驟裡 git checkout" "$(inject_run 'git checkout origin/other')"
  mutate "步驟裡 git switch" "$(inject_run 'git switch other')"
  mutate "步驟裡 git reset" "$(inject_run 'git reset --hard origin/other')"
  mutate "步驟裡 git -C dir checkout" "$(inject_run 'git -C . checkout origin/other')"
  mutate "步驟裡 git --git-dir=x checkout" "$(inject_run 'git --git-dir=.git checkout origin/other')"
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
  sed 's/^      - name: 測試$/&\
        shell: bash/' "$wf" > "$work/shell-bash.yml"
  expect_ok "對照:步驟 shell: bash 是允許的寫法" guard_only "$work/shell-bash.yml"
  mutate "步驟 shell: bash 加參數(bash --noprofile {0})" 's/^      - name: 測試$/&\
        shell: bash --noprofile {0}/'
  mutate "步驟自訂 shell" 's/^      - name: 測試$/&\
        shell: bash {0}/'
  mutate "步驟自訂 shell: sh" 's/^      - name: 測試$/&\
        shell: sh/'
  mutate "workflow 層 defaults.run.shell" 's/^permissions:$/defaults:\
  run:\
    shell: bash {0}\
permissions:/'
  mutate "job 層 defaults.run.shell" 's/^    timeout-minutes: 15$/&\
    defaults:\
      run:\
        shell: bash {0}/'
  mutate_reindented "|| echo ignore" 's/run: npm test$/run: npm test || echo ignore/'
  # 允許清單:只放行登記過、且只有一個 || 的完整行
  mutate "允許清單沒登記的 ||(只有 .tsv 裡的才放行)" 's/run: npm test$/run: npm test || echo probe/'

  # 3. 機密只在步驟層 env 的值,且必須剛好是 ${{ secrets.NAME }}、run 要用到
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

  # 4. concurrency
  mutate "job 層另設 concurrency" 's/^    timeout-minutes: 15$/&\
    concurrency: other/'
  mutate "cancel-in-progress 改 true" 's/cancel-in-progress: false/cancel-in-progress: true/'
  mutate "cancel-in-progress 改成運算式" 's/cancel-in-progress: false/cancel-in-progress: ${{ false }}/'
  mutate "拿掉 concurrency" '/^concurrency:/,/^  cancel-in-progress/d'
  mutate "concurrency group 改名" 's/^  group: deploy-.*/  group: deploy/'
}
