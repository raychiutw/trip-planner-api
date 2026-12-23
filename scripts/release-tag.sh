#!/bin/sh
set -eu

if [ -f VERSION ]; then
  version="$(tr -d '[:space:]' < VERSION)"
else
  version="$(node -p "require('./package.json').version")"
fi
notes="$(sh scripts/changelog-section.sh "$version")"

code=0
git ls-remote --exit-code --tags origin "refs/tags/v$version" >/dev/null || code=$?
case "$code" in
  0) echo "v$version 已存在，不重複建立"; exit 0 ;;
  2) ;;
  *) echo "查不到遠端 tag（git ls-remote 結束碼 $code）" >&2; exit 1 ;;
esac

gh release create "v$version" --target "${GITHUB_SHA:?}" --title "v$version" --notes "$notes"
