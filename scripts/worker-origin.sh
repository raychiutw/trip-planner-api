#!/bin/sh
# 印出 wrangler.toml 裡某個環境的 PUBLIC_ORIGIN(健康檢查的網址來源,不在 workflow 裡另寫一份)。
# 用法:scripts/worker-origin.sh staging|production
set -eu
cd "${PREFLIGHT_ROOT:-$(dirname "$0")/..}"
case "${1:?用法:$0 staging|production}" in
  staging) section='[vars]' ;;
  production) section='[env.production.vars]' ;;
  *) echo "未知環境:$1" >&2; exit 2 ;;
esac
awk -v sec="$section" '$0 == sec { on = 1; next } /^\[/ { on = 0 } on && /^PUBLIC_ORIGIN *=/ { gsub(/^[^"]*"|"[^"]*$/, ""); print; exit }' wrangler.toml | grep . || { echo "wrangler.toml 找不到 $1 的 PUBLIC_ORIGIN" >&2; exit 1; }
