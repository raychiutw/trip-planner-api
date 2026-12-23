#!/bin/sh
# 印出 CHANGELOG.md 裡某個版本那一段(不含標題行)。
# 標題接受 `## X.Y.Z`、`## [X.Y.Z]`,後面可接 ` - 日期` 之類的後綴(Keep a Changelog 格式)。
# 找不到該版本,或那一段是空的就以 1 結束,什麼都不印。
# 用法:scripts/changelog-section.sh <版本號> [CHANGELOG 路徑]
# 發版時 GitHub Release 的說明從這裡取;production-preflight 也用它確認這個版本有寫版本說明。
set -eu

version="${1:?用法:scripts/changelog-section.sh <版本號> [CHANGELOG 路徑]}"
file="${2:-CHANGELOG.md}"
[ -f "$file" ] || { echo "找不到 $file" >&2; exit 1; }

section="$(awk -v v="$version" '
  /^## / {
    if (found) exit
    h = substr($0, 4)
    sub(/^\[/, "", h)
    split(h, parts, /[] ]/)
    if (parts[1] == v) { found = 1; next }
  }
  found' "$file" | sed '/./,$!d')"

if [ -z "$section" ]; then
  echo "$file 沒有 \"## $version\" 的版本說明" >&2
  exit 1
fi
printf '%s\n' "$section"
