#!/bin/sh
# 檢查 /api/health:status 必須是 healthy、所有 checks 都是 ok;可再核對 version 與 sha。
# 用法:scripts/check-health.sh <url> [--sha <sha>] [--version <版本>]
# 重試只為了 Worker 冷啟動與剛部署的傳播延遲:HEALTH_ATTEMPTS(預設 3)次、間隔 HEALTH_RETRY_SLEEP(預設 10)秒。
# 要求 --sha 或 --version 但 health 沒回報該欄位,視為失敗(不是略過)。
set -eu
url="${1:?用法:$0 <url> [--sha <sha>] [--version <版本>]}"; shift
want_sha=""; want_version=""
while [ $# -gt 0 ]; do
  case "$1" in
    --sha) want_sha="${2-}"; shift 2 ;;
    --version) want_version="${2-}"; shift 2 ;;
    *) echo "未知參數:$1" >&2; exit 2 ;;
  esac
done
attempts="${HEALTH_ATTEMPTS:-3}"; pause="${HEALTH_RETRY_SLEEP:-10}"

check_once() {
  body="$(curl -fsS --max-time 20 "$url")" || { echo "連不上 $url" >&2; return 1; }
  printf '%s' "$body" | jq -e '.status == "healthy" and ((.checks // {}) | to_entries | length > 0 and all(.value == "ok"))' >/dev/null 2>&1 \
    || { echo "不健康:$body" >&2; return 1; }
  if [ -n "$want_sha" ]; then
    got="$(printf '%s' "$body" | jq -r '.sha // ""')"
    [ "$got" = "$want_sha" ] || { echo "sha 不符:健康檢查是 [$got],要求 [$want_sha]" >&2; return 1; }
  fi
  if [ -n "$want_version" ]; then
    got="$(printf '%s' "$body" | jq -r '.version // ""')"
    [ "$got" = "$want_version" ] || { echo "version 不符:健康檢查是 [$got],要求 [$want_version]" >&2; return 1; }
  fi
}

n=1
while ! check_once; do
  if [ "$n" -ge "$attempts" ]; then echo "健康檢查 $attempts 次都沒過:$url" >&2; exit 1; fi
  n=$((n + 1)); sleep "$pause"
done
echo "健康檢查通過:$url"
