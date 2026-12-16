#!/bin/sh
# scripts/check-workflow-hygiene.mjs 的守門測試(結構式:解析 YAML,不靠縮排與 pattern 黑名單)。
set -eu
cd "$(dirname "$0")/../.."
exec node scripts/tests/workflow-hygiene.test.mjs
