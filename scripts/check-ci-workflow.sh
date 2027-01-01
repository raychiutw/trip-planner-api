#!/bin/sh
# 守住 ci.yml:只有 push 到 master 且 tree 已由 PR 驗證時才略過,其餘一律跑完整驗證,且驗證內容固定。
# CI 的 release-guards job 與本機都能跑。用法:scripts/check-ci-workflow.sh [workflow 路徑]
set -eu
cd "$(dirname "$0")/.."
ruby scripts/ci-workflow-required.rb "${1:-.github/workflows/ci.yml}"
