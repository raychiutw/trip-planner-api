#!/bin/sh
# stage(beta)的版本號:建置時算出、不 commit 進 master。
#   版本號 = max(tag 算法, 專案版本)(以 x.y.z 數字比較):
#     tag 算法:最近一個正式版 tag(v<x.y.z>,必須是該 commit 的祖先)的 x.y.(z + N),
#       N = 該 commit 沿 first-parent 在 tag 之後的 commit 數(master 上等於 tag 之後合併的 PR 數)。
#     專案版本:該 commit 的 package.json 的 version(必須是 x.y.z);沒有 package.json(測試用暫存 repo)時只用 tag 算法。
#   所以發版 PR 已把 package.json 遞增到新版、tag 還沒打時,stage 就是新版本號;兩個正式版之間專案版本不大於 tag 算法結果,每次合併遞增。
# 用法:
#   scripts/beta-version.sh [commit]           印出 stage 版本號(預設 HEAD);在要算的 repo 裡執行
#   scripts/beta-version.sh greater A B        A 的 x.y.z 嚴格大於 B 時 exit 0,否則 exit 1
#   scripts/beta-version.sh latest-tag [commit] 印出該 commit 的祖先中最近的正式版 tag(給 production-preflight 用)
# 找不到正式版 tag 就失敗(workflow 的 checkout 要有 fetch-depth: 0 與 fetch-tags,否則拿不到 tag 與歷史)。
set -eu

greater() { # A B:A > B
  a="$1"; b="$2"
  for v in "$a" "$b"; do
    printf '%s\n' "$v" | grep -qE '^[0-9]+\.[0-9]+\.[0-9]+$' || { echo "不是 x.y.z 版本號:$v" >&2; return 2; }
  done
  [ "$a" != "$b" ] && [ "$(printf '%s\n%s\n' "$a" "$b" | sort -t. -k1,1n -k2,2n -k3,3n | tail -1)" = "$a" ]
}

latest_tag() { # commit
  git tag --merged "$1" -l 'v[0-9]*.[0-9]*.[0-9]*' \
    | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' \
    | sort -t. -k1.2,1n -k2,2n -k3,3n | tail -1 || true
}

if [ "${1:-}" = "greater" ]; then
  greater "${2:?用法:$0 greater A B}" "${3:?用法:$0 greater A B}"
  exit $?
fi

if [ "${1:-}" = "latest-tag" ]; then
  commit="${2:-HEAD}"
  git rev-parse --verify --quiet "$commit^{commit}" >/dev/null || { echo "找不到 commit:$commit" >&2; exit 1; }
  tag="$(latest_tag "$commit")"
  [ -n "$tag" ] || { echo "$commit 之前沒有正式版 tag(v<x.y.z>)" >&2; exit 1; }
  printf '%s\n' "$tag"
  exit 0
fi

commit="${1:-HEAD}"
git rev-parse --verify --quiet "$commit^{commit}" >/dev/null || { echo "找不到 commit:$commit" >&2; exit 1; }

tag="$(latest_tag "$commit")"
if [ -z "$tag" ]; then
  echo "$commit 之前沒有正式版 tag(v<x.y.z>):算不出 stage 版本號;checkout 要 fetch-depth: 0 並取回 tag" >&2
  exit 1
fi

base="${tag#v}"
major="${base%%.*}"; rest="${base#*.}"; minor="${rest%%.*}"; patch="${rest#*.}"
count="$(git rev-list --count --first-parent "$tag..$commit")"
computed="$major.$minor.$((patch + count))"

if git cat-file -e "$commit:package.json" 2>/dev/null; then
  version="$(git show "$commit:package.json" | sed -n 's/^  "version": "\([^"]*\)".*/\1/p' | head -1)"
  printf '%s\n' "$version" | grep -qE '^[0-9]+\.[0-9]+\.[0-9]+$' || { echo "$commit 的 package.json version 不是 x.y.z:$version" >&2; exit 1; }
  if greater "$version" "$computed"; then computed="$version"; fi
fi
printf '%s\n' "$computed"
