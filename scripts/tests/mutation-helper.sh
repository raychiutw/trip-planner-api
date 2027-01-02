#!/bin/sh
# mutation 測試共用:以 sed 改出變異檔,並確認「真的改到東西」(#1396)。
# 沒命中(錨點不存在)、sed 報錯或產出空檔時直接記 FAIL,不然守門會因空檔失敗、
# 測試卻記成「已擋下」,是恆真的 mutation。需要呼叫端先定義 bad(印 FAIL 並設 fail=1)。
# 用法:sed_mutation <名稱> <sed 腳本> <原檔> <輸出檔>;改到東西回 0,否則記 FAIL 並回 1。
sed_mutation() {
  sm_name="$1"; sm_script="$2"; sm_src="$3"; sm_dest="$4"
  if ! sed "$sm_script" "$sm_src" > "$sm_dest" 2>/dev/null || [ ! -s "$sm_dest" ] || cmp -s "$sm_src" "$sm_dest"; then
    bad "$sm_name(mutation 沒有改到東西)"
    return 1
  fi
}

# 守門案例先排進清單,最後由 run_queued_cases 在同一個 ruby 行程跑完(每案各啟動 4 次 ruby 太慢)。
# 需要呼叫端先定義 work(暫存目錄)、pass、bad、fail,而且最後一定要呼叫 run_queued_cases,否則排進去的案例不會跑。
# 用法:queue_case <ok|fail> <check|guard_only> <名稱> <檔案>
case_no=0
queue_case() {
  case_no=$((case_no + 1))
  cp "$4" "$work/case-$case_no.yml" || { bad "$3(變異檔不存在)"; return 0; }
  printf '%s\t%s\t%s\t%s\n' "$1" "$2" "$work/case-$case_no.yml" "$3" >> "$work/cases.tsv"
}
# 用法:run_queued_cases <staging|production>
run_queued_cases() { ruby scripts/tests/run-workflow-cases.rb "$1" "$work/cases.tsv" || fail=1; }

# 第二個參數是 check(兩層守門)或 guard_only(只跑 workflow-guards.rb)時排進清單,這兩個是層級名稱、不是指令;其他當成指令當場執行。
expect_ok() {
  eo_name="$1"; shift
  case "$1" in check|guard_only) queue_case ok "$1" "$eo_name" "$2"; return 0 ;; esac
  if "$@" >/dev/null 2>&1; then pass "$eo_name"; else bad "$eo_name(預期通過卻失敗)"; fi
}
expect_fail() {
  ef_name="$1"; shift
  case "$1" in check|guard_only) queue_case fail "$1" "$ef_name" "$2"; return 0 ;; esac
  if "$@" >/dev/null 2>&1; then bad "$ef_name(預期失敗卻通過)"; else pass "$ef_name"; fi
}
