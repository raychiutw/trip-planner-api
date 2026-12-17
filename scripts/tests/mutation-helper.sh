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
