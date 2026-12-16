#!/bin/sh
# 守住 production 部署 workflow 的結構;CI 的 release-guards job 與本機都能跑。
# 用法:scripts/check-production-workflow.sh [workflow 路徑]
# 兩層,都是解析 YAML 語法樹(不靠縮排、不 grep 整份檔,註解不算):
#   1. scripts/workflow-guards.rb:四個 repo 共用的結構式不變式(鎖 commit、不容錯、機密範圍、concurrency)
#   2. scripts/workflow-required.rb:本 repo 專屬的必要項(觸發、job 順序與 needs、master 限制、重試範圍…)
set -eu
cd "$(dirname "$0")/.."
file="${1:-.github/workflows/deploy-production.yml}"
[ -f "$file" ] || { echo "找不到 $file" >&2; exit 1; }
status=0
ruby scripts/workflow-guards.rb "$file" --group deploy-production --tolerated scripts/workflow-tolerated/production.tsv --allowed-if scripts/workflow-tolerated/production-if.tsv || status=1
ruby scripts/workflow-required.rb production "$file" || status=1
exit "$status"
