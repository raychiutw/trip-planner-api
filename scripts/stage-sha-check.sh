#!/bin/bash
# 確認 stage 跑的 commit 與要部署的 commit「程式上相同」。
# 需要 bash(read -d)。
# 用法:bash scripts/stage-sha-check.sh <stage sha> <要部署的 sha>(在 fetch-depth: 0 的 checkout 裡執行)
# 相同,或 stage sha 是要部署 commit 的祖先、且兩者之間只改了文件(*.md、docs/**)就通過。
# 後者是因為只改文件的合併不部署 stage(deploy-staging.yml 的 paths-ignore),stage 的 sha 會停在較早的 commit;
# 這份清單與 paths-ignore 必須一致(check-staging-workflow.sh 守住 paths-ignore)。
set -eu
stage="${1-}"; target="${2:?用法:$0 <stage sha> <要部署的 sha>}"
[ -n "$stage" ] || { echo "stage 沒有回報 sha(health 沒有 sha 欄位:stage 還沒部署過新版)" >&2; exit 1; }
git cat-file -e "$stage^{commit}" 2>/dev/null || { echo "找不到 stage 的 commit:$stage" >&2; exit 1; }
git cat-file -e "$target^{commit}" 2>/dev/null || { echo "找不到要部署的 commit:$target" >&2; exit 1; }
stage="$(git rev-parse "$stage^{commit}")"; target="$(git rev-parse "$target^{commit}")"
[ "$stage" = "$target" ] && exit 0
git merge-base --is-ancestor "$stage" "$target" || { echo "stage($stage)不是要部署的 commit($target)的祖先:stage 比較新或在別的分支上" >&2; exit 1; }
# --no-renames:rename 拆成「刪除舊路徑」與「新增新路徑」兩筆,否則 src/a.ts 搬成 docs/a.md 只會列出新路徑而溜過;
# -z 以 NUL 分隔:路徑含空白、換行也不會被拆錯。
bad=0
git diff --name-only --no-renames -z "$stage" "$target" > "${TMPDIR:-/tmp}/stage-sha-check.$$"
trap 'rm -f "${TMPDIR:-/tmp}/stage-sha-check.$$"' EXIT
while IFS= read -r -d '' f; do
  case "$f" in
    *.md|docs/*) ;;
    *) echo "stage 與要部署的 commit 之間有非文件的變更:$f(stage 還沒部署到最新?)" >&2; bad=1 ;;
  esac
done < "${TMPDIR:-/tmp}/stage-sha-check.$$"
exit "$bad"
