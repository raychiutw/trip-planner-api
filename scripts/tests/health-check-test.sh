#!/bin/sh
# scripts/check-health.sh 的測試(用 file:// 當假的 /api/health)。sh scripts/tests/health-check-test.sh
set -u
script="$(cd "$(dirname "$0")/.." && pwd)/check-health.sh"
fail=0
pass() { printf 'ok   %s\n' "$1"; }
bad() { printf 'FAIL %s\n' "$1"; fail=1; }
expect_ok() { name="$1"; shift; if "$@" >/dev/null 2>&1; then pass "$name"; else bad "$name(預期通過卻失敗)"; fi; }
expect_fail() { name="$1"; shift; if "$@" >/dev/null 2>&1; then bad "$name(預期失敗卻通過)"; else pass "$name"; fi; }
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
export HEALTH_RETRY_SLEEP=0 HEALTH_ATTEMPTS=2
h() { printf '%s' "$1" > "$work/h.json"; }
chk() { sh "$script" "file://$work/h.json" "$@"; }
ok='{"status":"healthy","checks":{"d1":"ok","googleMapsKey":"ok","oauthSigningKey":"ok"},"version":"0.2.0","sha":"abc123","ts":"2026-12-16T00:00:00.000Z"}'
h "$ok"
expect_ok "healthy 且所有 checks ok" chk
expect_ok "sha 相同" chk --sha abc123
expect_fail "sha 不同" chk --sha def456
expect_ok "version 相同" chk --version 0.2.0
expect_fail "version 不同" chk --version 0.3.0
h '{"status":"healthy","checks":{"d1":"ok"},"ts":"x"}'
expect_fail "要求 sha 但 health 沒回報 sha" chk --sha abc123
expect_ok "沒要求 sha 時沒有 sha 也行" chk
h '{"status":"degraded","checks":{"d1":"ok","googleMapsKey":"missing"},"ts":"x"}'
expect_fail "degraded 不算健康" chk
h '{"status":"healthy","checks":{"d1":"fail"},"ts":"x"}'
expect_fail "healthy 但有 check 不是 ok" chk
h 'not json'
expect_fail "不是 JSON" chk
expect_fail "連不上" sh "$script" "file://$work/none.json"
exit "$fail"
