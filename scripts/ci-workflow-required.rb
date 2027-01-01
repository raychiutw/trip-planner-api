#!/usr/bin/env ruby
# ci.yml 的必要項:在 YAML 語法樹上檢查(註解不算)。用法:ruby scripts/ci-workflow-required.rb <workflow>
# 重點是「略過」只能發生在一種情況:push,且 scripts/verified-tree.sh 回報 verified=true。
# 步驟的 if、指令與 checkout 都要與這裡列的完全相同;沒列出的設定(shell、defaults、env…)一律擋,避免驗證變成空跑。
require "yaml"

path = ARGV.shift or abort "用法:ci-workflow-required.rb <workflow>"
doc = YAML.safe_load(File.read(path), aliases: false)
errors = []
err = ->(m) { errors << "#{path}: #{m}" }

SKIP_IF = "steps.verified.outputs.verified != 'true'"
VERIFIED_STEP = { "id" => "verified", "if" => "github.event_name == 'push'",
                  "env" => { "GH_TOKEN" => "${{ github.token }}" }, "run" => "sh scripts/verified-tree.sh" }.freeze
PERMISSIONS = { "contents" => "read", "actions" => "read" }.freeze
# 每個 job 在略過條件下的指令,依序、逐字
COMMANDS = {
  "ci" => ["npm ci", "npm audit --audit-level=high", "npm run typecheck", "npm run typecheck:split-core", "npm test"],
  "release-guards" => [
    "sh scripts/check-ci-workflow.sh\nsh scripts/check-staging-workflow.sh\nsh scripts/check-production-workflow.sh",
    "for t in scripts/tests/*-test.sh; do\n  echo \"== $t\"\n  bash \"$t\"\ndone",
    "PREFLIGHT_ONLY=wrangler sh scripts/production-preflight.sh",
  ],
}.freeze

SETUP_NODE_WITH = { "node-version" => 26, "cache" => "npm" }.freeze
CHECKOUT_WITH = { "ci" => nil, "release-guards" => { "fetch-depth" => 0 } }.freeze
only_keys = lambda do |node, allowed, where|
  extra = node.keys.map { |k| k == true ? "on" : k } - allowed
  err.("#{where} 不可以有 #{extra.join("、")}") unless extra.empty?
end

only_keys.(doc, %w[name on permissions jobs], "最上層")
err.("最上層 permissions 必須只有 contents: read") unless doc["permissions"] == { "contents" => "read" }
on = doc["on"] || doc[true] # YAML 1.1:`on` 會被讀成 true
err.("觸發必須是 pull_request(不帶過濾)、push 到 master、workflow_call(目前:#{on.inspect})") unless on == { "pull_request" => nil, "push" => { "branches" => ["master"] }, "workflow_call" => nil }

jobs = doc["jobs"] || {}
err.("job 必須是 ci、release-guards、dependency-review(必要檢查的名稱)") unless jobs.keys == %w[ci release-guards dependency-review]
jobs.each do |name, job|
  # 不可以有 name(必要檢查的名稱會變)、needs、continue-on-error、defaults、env…
  only_keys.(job, %w[runs-on timeout-minutes permissions steps] + (name == "dependency-review" ? %w[if] : []), "job #{name}")
  err.("job #{name} 的 runs-on 必須是 ubuntu-latest") unless job["runs-on"] == "ubuntu-latest"
  (job["steps"] || []).each_with_index do |s, i|
    only_keys.(s, %w[name id if env run uses with continue-on-error], "job #{name} 第 #{i + 1} 步")
  end
end

review = jobs["dependency-review"] || {}
err.("dependency-review 必須在 PR 執行") unless review["if"] == "github.event_name == 'pull_request'"
checkout, action, *extra = review["steps"] || []
err.("dependency-review 必須剛好是 checkout 與 dependency-review-action(high 以上失敗),不可略過或容錯") unless
  extra.empty? && checkout.to_h.keys == %w[uses] && checkout["uses"].start_with?("actions/checkout@") &&
  action.to_h.keys == %w[uses with] && action["uses"].start_with?("actions/dependency-review-action@") &&
  action["with"] == { "fail-on-severity" => "high", "comment-summary-in-pr" => "never" }

COMMANDS.each do |name, commands|
  job = jobs[name] || {}
  err.("job #{name} 的權限必須剛好是 #{PERMISSIONS.inspect}") unless job["permissions"] == PERMISSIONS
  steps = (job["steps"] || []).map { |s| s.reject { |k, _| k == "name" } }
  checkout, verified, *rest = steps
  err.("job #{name} 第一步必須是 checkout,沒有 if,with 只能是 #{CHECKOUT_WITH[name].inspect}") unless checkout.to_h["uses"].to_s.start_with?("actions/checkout@") && (checkout.keys - %w[uses with]).empty? && checkout["with"] == CHECKOUT_WITH[name]
  err.("job #{name} 第二步必須剛好是 #{VERIFIED_STEP.inspect}(目前:#{verified.inspect})") unless verified == VERIFIED_STEP

  if name == "ci"
    tree, upload = rest.pop(2)
    err.("ci 最後兩步必須是「PR 測完後記下 tree 並上傳」") unless
      tree == { "id" => "tree", "if" => "github.event_name == 'pull_request'",
                "run" => "git rev-parse 'HEAD^{tree}' > \"$RUNNER_TEMP/ci-tree.txt\"\necho \"sha=$(cat \"$RUNNER_TEMP/ci-tree.txt\")\" >> \"$GITHUB_OUTPUT\"\n" } &&
      upload.to_h["uses"].to_s.start_with?("actions/upload-artifact@") && upload["if"] == "github.event_name == 'pull_request'" &&
      upload["continue-on-error"] == true && upload.dig("with", "name") == "ci-tree-${{ steps.tree.outputs.sha }}"
  end
  rest.each_with_index do |s, i|
    err.("job #{name} 第 #{i + 3} 步的 if 必須是 #{SKIP_IF}(目前:#{s["if"].inspect})") unless s["if"] == SKIP_IF
    err.("job #{name} 第 #{i + 3} 步不可以有 continue-on-error、env 或 id") if %w[continue-on-error env id].any? { |k| s.key?(k) }
  end
  actions = rest.select { |s| s.key?("uses") }
  ok = name == "ci" ? actions.size == 1 && rest[0].equal?(actions[0]) && actions[0]["uses"].start_with?("actions/setup-node@") && actions[0]["with"] == SETUP_NODE_WITH : actions.empty?
  err.("job #{name} 的驗證步驟只能用的 action:#{name == "ci" ? "開頭的 setup-node,with 是 #{SETUP_NODE_WITH.inspect}" : "沒有"}") unless ok
  actual = rest.filter_map { |s| s["run"]&.strip }
  err.("job #{name} 的驗證指令必須依序是 #{commands.inspect}(目前:#{actual.inspect})") unless actual == commands
end

if errors.empty? then exit 0 else warn errors.uniq; exit 1 end
