#!/bin/sh
# scripts/changelog-section.sh 的測試:sh scripts/tests/changelog-section-test.sh
set -u
script="$(cd "$(dirname "$0")/.." && pwd)/changelog-section.sh"
fail=0
pass() { printf 'ok   %s\n' "$1"; }
bad() { printf 'FAIL %s\n' "$1"; fail=1; }
eq() { if [ "$2" = "$3" ]; then pass "$1"; else bad "$1(預期 [$3],實得 [$2])"; fi; }
expect_fail() { name="$1"; shift; if "$@" >/dev/null 2>&1; then bad "$name(預期失敗卻通過)"; else pass "$name"; fi; }
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
f="$work/CHANGELOG.md"
cat > "$f" <<'MD'
# Changelog

## [Unreleased]

- 還沒發的

## [0.2.0] - 2026-12-20

- 新增 A
- 修正 B

## 0.1.1

- 純數字標題

## [0.1.0] - 2026-12-16

起始版本
MD
eq "方括號加日期" "$(sh "$script" 0.2.0 "$f")" "$(printf -- '- 新增 A\n- 修正 B')"
eq "純 ## X.Y.Z" "$(sh "$script" 0.1.1 "$f")" "- 純數字標題"
eq "最後一段" "$(sh "$script" 0.1.0 "$f")" "起始版本"
eq "Unreleased 可取" "$(sh "$script" Unreleased "$f")" "- 還沒發的"
expect_fail "找不到版本" sh "$script" 9.9.9 "$f"
expect_fail "0.2 不會誤配 0.2.0" sh "$script" 0.2 "$f"
printf '# C\n\n## [0.3.0] - 2026-01-01\n\n## [0.2.0]\n\n- x\n' > "$work/e.md"
expect_fail "空段落視為沒有" sh "$script" 0.3.0 "$work/e.md"
expect_fail "沒有 CHANGELOG 檔" sh "$script" 0.1.0 "$work/none.md"
exit "$fail"
