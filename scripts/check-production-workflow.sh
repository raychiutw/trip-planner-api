#!/bin/sh
# 守住 production 部署 workflow 的結構;CI 的 release-guards job 與本機都能跑。
# 用法:scripts/check-production-workflow.sh [workflow 路徑]
# 兩層守門的內容見 scripts/workflow-check.rb。
set -eu
cd "$(dirname "$0")/.."
file="${1:-.github/workflows/deploy-production.yml}"
[ -f "$file" ] || { echo "找不到 $file" >&2; exit 1; }
ruby scripts/workflow-check.rb production "$file"
