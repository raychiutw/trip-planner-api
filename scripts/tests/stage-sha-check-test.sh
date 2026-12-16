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
chk() { bash "$script" "$1" "$2"; }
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

# 路徑偽裝:rename、刪除、含空白的路徑都不能讓非文件變更溜過去
git checkout -q -b rn "$base"
mkdir -p docs; git mv src/a.ts docs/a.md; git commit -q -m "rename code to docs md"
expect_fail "把 src/a.ts 改名成 docs/a.md(rename 偽裝成文件)" chk "$base" "$(git rev-parse HEAD)"
git checkout -q -b del "$base"
git rm -q src/a.ts; git commit -q -m "delete code"
expect_fail "刪除程式碼" chk "$base" "$(git rev-parse HEAD)"
git checkout -q -b sp "$base"
mkdir -p "src/my dir"; echo x > "src/my dir/b ts.ts"; git add -A; git commit -q -m "space path code"
expect_fail "含空白的程式碼路徑" chk "$base" "$(git rev-parse HEAD)"
git checkout -q -b spd "$base"
mkdir -p "docs/my dir"; echo x > "docs/my dir/note x.txt"; echo y > "my notes.md"; git add -A; git commit -q -m "space path docs"
expect_ok "含空白的文件路徑" chk "$base" "$(git rev-parse HEAD)"
git checkout -q -b nl "$base"
printf 'x' > "$(printf 'src/new\nline.ts')"; git add -A; git commit -q -m "newline path code"
expect_fail "路徑含換行的程式碼" chk "$base" "$(git rev-parse HEAD)"
exit "$fail"
