#!/bin/sh
# scripts/production-preflight.sh 的測試:在暫存 repo 造出各種狀態。sh scripts/tests/production-preflight-test.sh
set -u
script="$(cd "$(dirname "$0")/.." && pwd)/production-preflight.sh"
fail=0
pass() { printf 'ok   %s\n' "$1"; }
bad() { printf 'FAIL %s\n' "$1"; fail=1; }
expect_ok() { name="$1"; shift; if "$@" >/dev/null 2>&1; then pass "$name"; else bad "$name(預期通過卻失敗)"; fi; }
expect_fail() { name="$1"; shift; if "$@" >/dev/null 2>&1; then bad "$name(預期失敗卻通過)"; else pass "$name"; fi; }

real="$(cd "$(dirname "$0")/../.." && pwd)"
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
cd "$work" && git init -q -b master repo && cd repo
git config user.email t@t; git config user.name t; git config commit.gpgsign false
export PREFLIGHT_ROOT="$work/repo" PREFLIGHT_SKIP_RELEASE_LOOKUP=1
pre() { sh "$script"; }

write_wrangler() { # 頂層環境 production環境
  cat > wrangler.toml <<TOML
name = "x"
[vars]
ENVIRONMENT = "$1"
[[d1_databases]]
binding = "DB"
[env.production]
name = "x-production"
[env.production.vars]
ENVIRONMENT = "$2"
TOML
}
write_pkg() { printf '{\n  "name": "x",\n  "version": "%s"\n}\n' "$1" > package.json; }
write_changelog() { printf '# Changelog\n\n## [Unreleased]\n\n## [%s] - 2026-12-16\n\n- 內容\n' "$1" > CHANGELOG.md; }

write_wrangler preview production; write_pkg 0.2.0; write_changelog 0.2.0
git add -A; git commit -q -m base; git tag v0.1.0
expect_ok "版本大於 tag、有 CHANGELOG、環境正確" pre

write_pkg 0.1.0; write_changelog 0.1.0
expect_fail "版本等於最近 tag(沒遞增)" pre
write_pkg 0.0.9; write_changelog 0.0.9
expect_fail "版本小於最近 tag" pre
write_pkg 0.2; write_changelog 0.2
expect_fail "版本不是 x.y.z" pre
write_pkg 0.2.0; write_changelog 0.1.5
expect_fail "CHANGELOG 沒有這個版本段落" pre
write_changelog 0.2.0
printf '# C\n\n## [0.2.0] - 2026-12-16\n\n' > CHANGELOG.md
expect_fail "CHANGELOG 段落是空的" pre
write_changelog 0.2.0
expect_ok "還原後通過" pre

git tag v0.2.0
expect_fail "v0.2.0 tag 已存在" pre
git tag -d v0.2.0 >/dev/null
expect_ok "刪掉 tag 後通過" pre

# Release 查詢:沒有略過旗標且 gh 說存在 → 失敗(用假的 gh)
mkdir -p "$work/bin"
printf '#!/bin/sh\nexit 0\n' > "$work/bin/gh"; chmod +x "$work/bin/gh"
expect_fail "GitHub Release 已存在" env -u PREFLIGHT_SKIP_RELEASE_LOOKUP PATH="$work/bin:$PATH" sh "$script"
printf '#!/bin/sh\nexit 1\n' > "$work/bin/gh"
expect_ok "GitHub Release 不存在" env -u PREFLIGHT_SKIP_RELEASE_LOOKUP PATH="$work/bin:$PATH" sh "$script"

# wrangler.toml 環境被改壞
write_wrangler production production
expect_fail "頂層 ENVIRONMENT 被改成 production" pre
write_wrangler preview preview
expect_fail "production 的 ENVIRONMENT 被改成 preview" pre
write_wrangler preview production
sed -i.bak '/^\[env.production\]/,$d' wrangler.toml; rm -f wrangler.toml.bak
expect_fail "沒有 [env.production]" pre
write_wrangler preview production
expect_ok "還原 wrangler.toml 後通過" pre

# 以真實 repo 的 wrangler.toml 驗證(防止有人誤改設定)
expect_ok "目前 repo 的 wrangler.toml 環境設定正確" env PREFLIGHT_ROOT="$real" PREFLIGHT_ONLY=wrangler sh "$script"
exit "$fail"
