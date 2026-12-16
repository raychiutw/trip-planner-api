#!/bin/sh
# scripts/stage-sha-check.sh 的測試:stage 跑的 commit 與要部署的 commit 之間只能差文件。sh scripts/tests/stage-sha-check-test.sh
set -u
script="$(cd "$(dirname "$0")/.." && pwd)/stage-sha-check.sh"
fail=0
pass() { printf 'ok   %s\n' "$1"; }
bad() { printf 'FAIL %s\n' "$1"; fail=1; }
expect_ok() { name="$1"; shift; if "$@" >/dev/null 2>&1; then pass "$name"; else bad "$name(預期通過卻失敗)"; fi; }
expect_fail() { name="$1"; shift; if "$@" >/dev/null 2>&1; then bad "$name(預期失敗卻通過)"; else pass "$name"; fi; }
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
cd "$work" && git init -q -b master repo && cd repo
git config user.email t@t; git config user.name t; git config commit.gpgsign false
mkdir -p src docs; echo a > src/a.ts; git add -A; git commit -q -m root
base="$(git rev-parse HEAD)"
chk() { sh "$script" "$1" "$2"; }
expect_ok "相同 commit" chk "$base" "$base"
echo b >> README.md; echo c > docs/x.txt; git add -A; git commit -q -m docs
docs="$(git rev-parse HEAD)"
expect_ok "之後只差 .md 與 docs/**" chk "$base" "$docs"
echo b >> src/a.ts; git add -A; git commit -q -m code
code="$(git rev-parse HEAD)"
expect_fail "之後差了程式碼" chk "$base" "$code"
echo c > migrations.sql; git add -A; git commit -q -m mig
expect_fail "stage 比要部署的新(不是祖先)" chk "$(git rev-parse HEAD)" "$base"
expect_fail "stage sha 不存在" chk deadbeefdeadbeefdeadbeefdeadbeefdeadbeef "$base"
expect_fail "stage sha 為空" chk "" "$base"
exit "$fail"
