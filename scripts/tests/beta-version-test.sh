#!/bin/sh
# scripts/beta-version.sh 的測試:在暫存 repo 造出各種歷史。sh scripts/tests/beta-version-test.sh
set -u
script="$(cd "$(dirname "$0")/.." && pwd)/beta-version.sh"
fail=0
pass() { printf 'ok   %s\n' "$1"; }
bad() { printf 'FAIL %s\n' "$1"; fail=1; }
eq() { if [ "$2" = "$3" ]; then pass "$1"; else bad "$1(預期 $3,實得 $2)"; fi; }
expect_fail() { name="$1"; shift; if "$@" >/dev/null 2>&1; then bad "$name(預期失敗卻通過)"; else pass "$name"; fi; }

work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
cd "$work" && git init -q -b master repo && cd repo
git config user.email t@t; git config user.name t; git config commit.gpgsign false
c() { git commit -q --allow-empty -m "$1"; }
ver() { sh "$script" "$@"; }

c root
expect_fail "沒有 tag 報錯" ver
git tag v0.1.0
eq "tag 當下是 +0" "$(ver)" "0.1.0"
c p1; eq "tag 之後 1 次" "$(ver)" "0.1.1"
c p2; c p3; eq "tag 之後 3 次" "$(ver)" "0.1.3"
eq "指定較早的 commit" "$(ver HEAD~2)" "0.1.1"
eq "同一個 commit 重算相同" "$(ver)" "$(ver)"

# 非 first-parent:feature branch 上的 3 個 commit 併入後,master 只多 1 個 merge commit。
git checkout -q -b feature; c f1; c f2; c f3; git checkout -q master
git merge -q --no-ff feature -m "merge feature"
eq "merge 進來的分支 commit 不重複計算" "$(ver)" "0.1.4"

# 非正式版 tag 不算;不是祖先的 tag 不算;版本最大者優先(數字比較)。
git tag v0.99.0-rc1; git tag beta-1
eq "忽略非 x.y.z 的 tag" "$(ver)" "0.1.4"
git checkout -q -b other HEAD~4; c o1; git tag v9.9.9; git checkout -q master
eq "不是祖先的 tag 不算" "$(ver)" "0.1.4"
git tag v0.10.0; git tag v0.9.0
eq "最新 tag 數字比較(0.10.0 > 0.9.0)" "$(ver)" "0.10.0"
git tag -d v0.10.0 v0.9.0 >/dev/null
expect_fail "不存在的 commit 報錯" ver nonexistent
if ver | grep -qE '^[0-9]+\.[0-9]+\.[0-9]+$'; then pass "格式 x.y.z"; else bad "格式 x.y.z"; fi

# latest-tag 子命令(給 preflight 用)
eq "latest-tag 印出最近正式 tag" "$(sh "$script" latest-tag)" "v0.1.0"

# 專案版本(package.json 的 version)與 tag 算法取較大者。
setproj() { printf '{\n  "name": "x",\n  "version": "%s"\n}\n' "$1" > package.json; git add package.json; git commit -q -m "proj $1"; }
cd "$work" && git init -q -b master rel && cd rel
git config user.email t@t; git config user.name t; git config commit.gpgsign false
c root; git tag v0.1.0; c m1; c m2
setproj 0.1.0
eq "專案版本等於 tag:遞增(專案檔 commit 也算 1 次)" "$(ver)" "0.1.3"
setproj 0.2.0
eq "專案版本 0.2.0 大於 tag 算法(0.1.4):beta 是 0.2.0" "$(ver)" "0.2.0"
c m3; c m4
eq "tag 還沒打、再合併多次:仍是 0.2.0" "$(ver)" "0.2.0"
for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16; do c x$i; done
eq "tag 算法超過專案版本(0.1.22 < 0.2.0)仍 0.2.0" "$(ver)" "0.2.0"
git tag v0.2.0
eq "正式版 tag 後回到遞增起點" "$(ver)" "0.2.0"
c n1; eq "正式版之後的平常 master:遞增" "$(ver)" "0.2.1"
setproj 0.2
expect_fail "專案版本不是 x.y.z 報錯" ver
setproj 0.2.0
eq "較早的 commit 用當時的專案版本" "$(ver HEAD~2)" "0.2.1"

# mutation:把實作改壞,對應的情境必須轉紅(證明斷言不是恆真)。
c mu1; setproj 0.3.0
mutscript() { sed "$1" "$script" > "$work/mut.sh"; if cmp -s "$script" "$work/mut.sh"; then bad "mutation 沒有改到任何東西:$1"; fi; }
mutscript 's/if greater "\$version" "\$computed"; then computed="\$version"; fi/:/'
eq "mutation:只用 tag 算法(拿掉 max),不再是 0.3.0" "$(sh "$work/mut.sh")" "0.2.5"
eq "對照:未改壞的實作是 0.3.0" "$(ver)" "0.3.0"

g() { sh "$script" greater "$@"; }
g 0.2.0 0.1.7 && pass "0.2.0 > 0.1.7" || bad "0.2.0 > 0.1.7"
g 0.1.10 0.1.9 && pass "數字比較(10 > 9)" || bad "數字比較(10 > 9)"
expect_fail "相等不算大於" g 0.1.1 0.1.1
expect_fail "0.1.1 不大於 0.1.7" g 0.1.1 0.1.7
expect_fail "格式不對報錯" g 0.1 0.0.1
exit "$fail"
