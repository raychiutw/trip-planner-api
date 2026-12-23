#!/bin/sh
# scripts/retry-on-timeout.sh 的測試:只對網路逾時類錯誤重試、最多 3 次。sh scripts/tests/retry-on-timeout-test.sh
set -u
script="$(cd "$(dirname "$0")/.." && pwd)/retry-on-timeout.sh"
fail=0
pass() { printf 'ok   %s\n' "$1"; }
bad() { printf 'FAIL %s\n' "$1"; fail=1; }
eq() { if [ "$2" = "$3" ]; then pass "$1"; else bad "$1(預期 $3,實得 $2)"; fi; }
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
export RETRY_SLEEPS="0 0"
# 假指令:前 N 次輸出訊息並失敗,之後成功;計數寫檔。
cat > "$work/cmd.sh" <<'SH'
#!/bin/sh
n="$(cat "$COUNT" 2>/dev/null || echo 0)"; n=$((n+1)); echo "$n" > "$COUNT"
if [ "$n" -le "$FAILS" ]; then echo "$MSG" >&2; exit 1; fi
echo done
SH
run() { COUNT="$work/count" FAILS="$1" MSG="$2" sh "$script" sh "$work/cmd.sh" >/dev/null 2>&1; echo $?; }
reset() { rm -f "$work/count"; }
count() { cat "$work/count" 2>/dev/null || echo 0; }

reset; eq "成功:不重試" "$(run 0 x)" "0"; eq "成功只跑 1 次" "$(count)" "1"
reset; eq "逾時 1 次後成功" "$(run 1 'Error: request timed out')" "0"; eq "跑 2 次" "$(count)" "2"
reset; eq "ECONNRESET 2 次後成功" "$(run 2 'read ECONNRESET')" "0"; eq "跑 3 次" "$(count)" "3"
reset; eq "逾時 3 次仍失敗:最多 3 次" "$(run 9 'fetch failed: ETIMEDOUT')" "1"; eq "只跑 3 次" "$(count)" "3"
reset; eq "Cloudflare 5xx 重試" "$(run 1 'A request to the Cloudflare API failed. status 503')" "0"; eq "5xx 跑 2 次" "$(count)" "2"
reset; eq "非逾時錯誤不重試" "$(run 9 'Error: Worker exceeded script size limit')" "1"; eq "只跑 1 次" "$(count)" "1"
reset; eq "認證錯誤不重試" "$(run 9 'Authentication error [code: 10000]')" "1"; eq "認證只跑 1 次" "$(count)" "1"
# 重試腳本本身不可含 migration 指令
if grep -q 'migrations apply' "$script"; then bad "retry-on-timeout.sh 不可出現 migrations apply"; else pass "retry-on-timeout.sh 沒有 migrations apply"; fi
exit "$fail"
