#!/bin/sh
# 只對「網路逾時類」錯誤重試的包裝:共 2 次(重試 1 次),間隔 30 秒。
# 用法:scripts/retry-on-timeout.sh <指令...>
# 只能包「可安全重做」的步驟(wrangler deploy);有狀態的步驟(d1 migrations)不可經過這裡,
# 失敗要停下來由人判斷。check-*-workflow.sh 守住這個範圍。
# 非逾時錯誤(認證、腳本過大…)不重試,直接失敗。
set -u
max_attempts=2
wait_seconds=30
out="$(mktemp)"; trap 'rm -f "$out"' EXIT
attempt=1
while :; do
  "$@" > "$out" 2>&1
  code=$?
  cat "$out"
  [ "$code" -eq 0 ] && exit 0
  if ! grep -qiE 'timed out|timeout|ETIMEDOUT|ECONNRESET|socket hang up|fetch failed|status (5[0-9][0-9])|HTTP 5[0-9][0-9]' "$out"; then
    echo "不是網路逾時類錯誤,不重試" >&2
    exit "$code"
  fi
  [ "$attempt" -ge "$max_attempts" ] && { echo "共執行 $max_attempts 次仍逾時" >&2; exit "$code"; }
  echo "第 $attempt 次逾時,$wait_seconds 秒後重試" >&2
  sleep "$wait_seconds"
  attempt=$((attempt + 1))
done
