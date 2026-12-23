#!/bin/sh
# 正式部署開跑前的檢查:deploy-production.yml 的第一關,本機也能跑。
#   1. package.json 版本是 x.y.z
#   2. CHANGELOG.md 有這個版本的段落(GitHub Release 的說明取自它)
#   3. 版本比最近的正式版 tag 大(發版 PR 要遞增版本)
#   4. tag v<版本> 不存在,且 GitHub Release v<版本> 不存在(已存在表示這個版本發過了);PREFLIGHT_SKIP_RELEASE_LOOKUP=1 略過 Release 查詢(本機沒有 gh 或離線)
#   5. wrangler.toml:[env.production] 存在,頂層 ENVIRONMENT 是 preview、production 的是 production(防止誤改)
# PREFLIGHT_ROOT 指向別的專案根目錄(測試用);PREFLIGHT_ONLY=wrangler 只做第 5 項。
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
cd "${PREFLIGHT_ROOT:-$here/..}"
fail=0
err() { echo "preflight:$1" >&2; fail=1; }

# 區段內的 ENVIRONMENT 值:$1 = 區段標頭(完整一行,例如 [vars])
env_value() {
  awk -v sec="$1" '$0 == sec { on = 1; next } /^\[/ { on = 0 } on && /^ENVIRONMENT *=/ { gsub(/^[^"]*"|"[^"]*$/, ""); print; exit }' wrangler.toml
}
check_wrangler() {
  grep -q '^\[env\.production\]' wrangler.toml || err "wrangler.toml 沒有 [env.production]"
  [ "$(env_value '[vars]')" = "preview" ] || err "wrangler.toml 頂層 ENVIRONMENT 必須是 preview(staging)"
  [ "$(env_value '[env.production.vars]')" = "production" ] || err "wrangler.toml [env.production.vars] 的 ENVIRONMENT 必須是 production"
}

if [ "${PREFLIGHT_ONLY:-}" = "wrangler" ]; then
  check_wrangler
  exit "$fail"
fi

version="$(sed -n 's/^  "version": "\([^"]*\)".*/\1/p' package.json | head -1)"
if ! printf '%s\n' "$version" | grep -qE '^[0-9]+\.[0-9]+\.[0-9]+$'; then
  echo "preflight:package.json 的 version 不是 x.y.z:$version" >&2; exit 1
fi
sh "$here/changelog-section.sh" "$version" CHANGELOG.md >/dev/null 2>&1 || err "CHANGELOG.md 沒有 \"## [$version]\" 的版本說明(或段落是空的)"

tag="$(sh "$here/beta-version.sh" latest-tag HEAD 2>/dev/null || true)"
if [ -z "$tag" ]; then
  err "找不到最近的正式版 tag(checkout 要 fetch-depth: 0 與 fetch-tags)"
elif ! sh "$here/beta-version.sh" greater "$version" "${tag#v}" 2>/dev/null; then
  err "版本 $version 必須大於最近的正式版 $tag(發版 PR 要遞增 package.json 版本)"
fi

git rev-parse --verify --quiet "refs/tags/v$version" >/dev/null && err "tag v$version 已存在,這個版本發過了"
if [ "${PREFLIGHT_SKIP_RELEASE_LOOKUP:-}" != "1" ]; then
  if gh release view "v$version" >/dev/null 2>&1; then err "GitHub Release v$version 已存在,這個版本發過了"; fi
fi
check_wrangler
[ "$fail" -eq 0 ] && echo "OK:正式版 $version 可以開跑"
exit "$fail"
