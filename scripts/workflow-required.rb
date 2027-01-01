#!/usr/bin/env ruby
# 本 repo 專屬的部署 workflow 必要項:在 YAML 語法樹上檢查 job／step(註解不算、不 grep 整份檔)。
# 共通的結構式不變式(鎖 commit、不容錯、機密、concurrency)在 workflow-guards.rb。
# 用法:ruby scripts/workflow-required.rb staging|production <workflow>
require "yaml"

kind = ARGV.shift
path = ARGV.shift or abort "用法:workflow-required.rb staging|production <workflow>"
abort "kind 必須是 staging 或 production" unless %w[staging production].include?(kind)
doc = YAML.safe_load(File.read(path), aliases: false)
errors = []
err = ->(m) { errors << "#{path}: #{m}" }
jobs = doc["jobs"] || {}

# ---- 實際會執行的指令:直接讀 workflow-guards.rb --print-commands-json(每個 job 每一步的指令,語法樹對應、不經字串標記)
require "json"
require "open3"
out, st = Open3.capture2e("ruby", File.join(__dir__, "workflow-guards.rb"), path, "--print-commands-json")
abort "#{path}: --print-commands-json 失敗:#{out}" unless st.success?
eff = Hash.new { |h, k| h[k] = [] }
JSON.parse(out)["jobs"].each do |jn, steps|
  steps.each { |st2| eff[[jn, st2["index"]]] = st2["commands"].to_s.lines.map(&:strip).reject(&:empty?) }
end
code = ->(jn, i) { eff[[jn, i]] }
steps_of = ->(j) { (jobs.dig(j, "steps") || []) }
runs_of = ->(j) { steps_of.(j).each_index.map { |i| code.(j, i).join("\n") } }
all_runs = jobs.keys.flat_map { |j| runs_of.(j) }
job_text = ->(j) { runs_of.(j).join("\n") }
need = ->(j, re, why) { err.("job #{j} 缺少:#{why}") unless jobs.key?(j) && job_text.(j) =~ re }
forbid_job = ->(j, re, why) { err.("job #{j} 不可以有:#{why}") if jobs.key?(j) && job_text.(j) =~ re }
norm = ->(v) { Array(v).map(&:to_s) }
checkout_with = ->(j) { steps_of.(j).find { |s| s["uses"].to_s.start_with?("actions/checkout") }&.fetch("with", nil) || {} }
cond = ->(j) { jobs.dig(j, "if").to_s }

# ---- 觸發
on = doc["on"] || doc[true] # YAML 1.1:`on` 會被讀成 true
err.("缺少 on") unless on.is_a?(Hash)
on_keys = on.is_a?(Hash) ? on.keys.map(&:to_s) : []
# ---- 權限、concurrency 以外的共通
err.("最上層 permissions 必須只有 contents: read") unless doc["permissions"] == { "contents" => "read" }
err.("任何地方都不可以有 reviewers(不加審核人是明確決定)") if YAML.dump(doc) =~ /^\s*reviewers:/
err.("沒有任何 job 可以用 write-all") if YAML.dump(doc) =~ /write-all/

# ---- Cloudflare 憑證:只在 wrangler 步驟的 step env,且成套(workflow-guards.rb 另管 secrets 範圍)
jobs.each do |jn, job|
  err.("job #{jn} 層 env 不可以放 CLOUDFLARE_*") if job["env"].is_a?(Hash) && job["env"].keys.any? { |k| k.to_s.start_with?("CLOUDFLARE_") }
  (job["steps"] || []).each_with_index do |s, i|
    env = s["env"].is_a?(Hash) ? s["env"].keys.map(&:to_s) : []
    wr = code.(jn, i).any? { |l| l =~ /(\A|[\s;&|(])wrangler\s+[a-z]/ }
    err.("jobs.#{jn}.steps[#{i}] 非 wrangler 步驟拿到 Cloudflare 憑證") if env.any? { |k| k.start_with?("CLOUDFLARE_") } && !wr
    err.("jobs.#{jn}.steps[#{i}] wrangler 步驟要有成套的 CLOUDFLARE_API_TOKEN 與 CLOUDFLARE_ACCOUNT_ID") if wr && !(env.include?("CLOUDFLARE_API_TOKEN") && env.include?("CLOUDFLARE_ACCOUNT_ID"))
  end
end
err.("最上層 env 不可以放 CLOUDFLARE_*") if doc["env"].is_a?(Hash) && doc["env"].keys.any? { |k| k.to_s.start_with?("CLOUDFLARE_") }

# retry-on-timeout.sh:全 workflow 只能一處,且是 wrangler deploy;migrations apply 不得經過它
retry_lines = all_runs.flat_map { |r| r.lines.map(&:strip) }.select { |l| l.include?("retry-on-timeout.sh") }
err.("retry-on-timeout.sh 只能用在 wrangler deploy 一處(目前 #{retry_lines.size} 處)") unless retry_lines.size == 1 && retry_lines[0] =~ /retry-on-timeout\.sh npx wrangler deploy /
all_runs.flat_map { |r| r.lines.map(&:strip) }.each { |l| err.("migrations apply 不得經過重試:#{l}") if l.include?("migrations apply") && l.include?("retry-on-timeout") }

# 兩者共通:migration 閘門先於測試(verify)
vr = runs_of.("verify")
gi = vr.index { |r| r.include?("node scripts/migration-gate.ts") }
ti = vr.index { |r| r =~ /^npm test$/ }
err.("verify:migration 閘門要排在測試之前(且兩者都要有)") unless gi && ti && gi < ti

if kind == "staging"
  err.("stage 只能由 push 觸發(目前:#{on_keys.inspect})") unless on_keys == ["push"]
  push = on["push"] || {}
  err.("stage 只在 master 的 push 觸發") unless push["branches"] == ["master"]
  err.("paths-ignore 必須剛好是 '**/*.md' 與 'docs/**'(目前:#{push["paths-ignore"].inspect})") unless push["paths-ignore"] == ["**/*.md", "docs/**"]
  err.("不可以用 paths 白名單") if push.key?("paths")
  err.("job 只能是 verify、deploy") unless jobs.keys == %w[verify deploy]
  %w[verify deploy].each { |j| err.("job #{j} 缺少 DEPLOY_ENABLED 開關") unless cond.(j).include?("vars.DEPLOY_ENABLED == 'true'") }
  # 測試可以因為 tree 已由 PR 的 CI 驗證而略過;判斷只能來自 verified-tree.sh,migration 閘門一律執行
  skip_if = "steps.verified.outputs.verified != 'true'"
  vs = steps_of.("verify")
  vi = vs.index { |s| s["id"] == "verified" }
  err.("verify 要有 id 為 verified 的步驟,只執行 verified-tree.sh、帶 GH_TOKEN、沒有 if") unless vi && code.("verify", vi) == ["sh scripts/verified-tree.sh"] && vs[vi]["env"] == { "GH_TOKEN" => "${{ github.token }}" } && !vs[vi].key?("if")
  vs.each_with_index do |s, i|
    err.("verify 的 steps[#{i}] 不可以寫 GITHUB_OUTPUT(略過與否只由 verified-tree.sh 決定)") if code.("verify", i).any? { |l| l.include?("GITHUB_OUTPUT") }
    skippable = (code.("verify", i) & ["npm ci", "npm test"]).any?
    err.("verify 的 steps[#{i}] #{skippable ? "略過條件必須是 #{skip_if}" : "不可以有 if"}(目前:#{s["if"].inspect})") unless s["if"] == (skippable ? skip_if : nil)
    err.("verify 的 verified 步驟要排在安裝與測試之前") if skippable && !(vi && vi < i)
  end
  node = vs.find { |s| s["uses"].to_s.start_with?("actions/setup-node@") }
  err.("verify 的 setup-node 在略過 npm ci 時不可以用 cache(會存下空的 cache)") unless node&.dig("with", "cache") == "${{ #{skip_if} && 'npm' || '' }}"
  err.("verify 的權限必須剛好是 contents: read 與 actions: read") unless jobs.dig("verify", "permissions") == { "contents" => "read", "actions" => "read" }
  err.("deploy 要等 verify") unless norm.(jobs.dig("deploy", "needs")) == ["verify"]
  jobs.each { |jn, j| err.("job #{jn} 不得用 environment production") if j["environment"].to_s == "production" }
  all_runs.each { |r| err.("stage 不得動 production:#{r.lines.grep(/--env production/).first}") if r =~ /--env\s+production/ || r =~ /-e\s+production/ }
  all_runs.each { |r| err.("stage 不建 Release") if r.include?("gh release create") }
  w = checkout_with.("deploy")
  err.("deploy 的 checkout 要取完整歷史") unless w["fetch-depth"].to_s == "0"
  err.("deploy 的 checkout 要取 tag") unless w["fetch-tags"] == true
  need.("deploy", %r{beta-version\.sh HEAD}, "stage 版本號由 beta-version.sh 算出")
  dr = runs_of.("deploy")
  mi = dr.index { |r| r =~ /^npx wrangler d1 migrations apply DB --remote$/ }
  di = dr.index { |r| r =~ /^sh scripts\/retry-on-timeout\.sh npx wrangler deploy --var APP_VERSION:"\$APP_VERSION" --var GIT_SHA:"\$GITHUB_SHA"$/ }
  err.("deploy:migration(遠端 stage)要有且排在 wrangler deploy 之前,部署注入 APP_VERSION 與 GIT_SHA 並經逾時重試") unless mi && di && mi < di
  need.("deploy", %r{check-health\.sh .*--sha "\$GITHUB_SHA"}, "事後健康檢查核對 sha")
  hi = dr.index { |r| r.include?("check-health.sh") }
  err.("健康檢查要在部署之後") unless hi && di && hi > di
else
  err.("production 只能手動觸發(目前:#{on_keys.inspect})") unless on_keys == ["workflow_dispatch"]
  err.("workflow_dispatch 不可以帶輸入") if on["workflow_dispatch"].is_a?(Hash) && on["workflow_dispatch"].key?("inputs")
  order = %w[preflight check test stage-health verify migrate deploy post-check github-release]
  err.("job 順序必須是 #{order.join(" → ")}(目前:#{jobs.keys.join(" → ")})") unless jobs.keys == order
  { "check" => %w[preflight], "test" => %w[check], "stage-health" => %w[check test], "verify" => %w[stage-health],
    "migrate" => %w[verify], "deploy" => %w[migrate], "post-check" => %w[deploy], "github-release" => %w[post-check] }.each do |j, n|
    err.("job #{j} 必須等 #{n.join("、")}(目前:#{norm.(jobs.dig(j, "needs")).inspect})") unless norm.(jobs.dig(j, "needs")) == n
  end
  err.("preflight 不能有 needs") if jobs.dig("preflight", "needs")
  { "verify" => "stage-health", "migrate" => "verify", "deploy" => "migrate", "post-check" => "deploy", "github-release" => "post-check" }.each do |j, n|
    err.("job #{j} 的 if 必須有 !cancelled() 且 needs.#{n}.result == 'success'(否則 test 略過時會連帶略過)") unless cond.(j).include?("!cancelled()") && cond.(j).include?("needs.#{n}.result == 'success'")
  end
  # 限 master:除了 preflight(它必須明確失敗)與 test(reusable)以外,每個 job 自己檢查
  (order - %w[preflight test]).each { |j| err.("job #{j} 缺少 master 限制") unless cond.(j).include?("github.ref == 'refs/heads/master'") }
  err.("preflight 不可以用 if 略過(非 master 要明確失敗,不能綠色空跑)") if jobs.dig("preflight")&.key?("if")
  need.("preflight", /GITHUB_REF" != "refs\/heads\/master"/, "非 master 就失敗的檢查")
  need.("preflight", /^exit 1$/, "非 master 要 exit 1")
  need.("preflight", /^sh scripts\/production-preflight\.sh$/, "production-preflight.sh")
  err.("preflight 的 checkout 要取完整歷史") unless checkout_with.("preflight")["fetch-depth"].to_s == "0"
  # environment
  %w[migrate deploy].each { |j| err.("job #{j} 必須 environment: production") unless jobs.dig(j, "environment") == "production" }
  (order - %w[migrate deploy]).each { |j| err.("job #{j} 不應綁 environment") if jobs.dig(j, "environment") }
  # CI 已通過
  need.("check", /parents\[1\]\.sha/, "取合併 commit 的第二個 parent(PR head)")
  need.("check", /head_sha=\$head&event=pull_request&status=success/, "查 pull_request 事件的 ci.yml 成功 run")
  forbid_job.("check", /head_sha=\$SHA/, "用合併 commit 的 SHA 查 CI")
  err.("test 必須在 CI 未通過時才呼叫 ci.yml") unless jobs.dig("test", "uses") == "./.github/workflows/ci.yml" && cond.("test").include?("needs.check.outputs.tested != 'true'")
  # ci.yml 的 job 宣告了 actions: read(ci-workflow-required.rb 守住);呼叫端給得比它少,整個部署會無法啟動
  err.("test 的權限必須剛好是 contents: read 與 actions: read(與 ci.yml 一致)") unless jobs.dig("test", "permissions") == { "contents" => "read", "actions" => "read" }
  # stage
  need.("stage-health", /^sh scripts\/check-health\.sh "\$url"$/, "檢查 stage 的 health")
  need.("stage-health", /^body="\$\(curl -fsS "\$url"\)"$/, "取 stage 回應先存變數(curl 失敗要直接失敗)")
  need.("stage-health", /printf '%s' "\$body" \| jq -r '\.sha/, "sha 取自該回應")
  need.("stage-health", /^bash scripts\/stage-sha-check\.sh "\$STAGE_SHA" "\$GITHUB_SHA"$/, "stage 的 sha 與要部署的 commit 比對")
  need.("stage-health", /worker-origin\.sh staging/, "檢查的是 stage 的 origin")
  forbid_job.("stage-health", /worker-origin\.sh production/, "stage 檢查指到 production")
  err.("stage-health 的 checkout 要取完整歷史") unless checkout_with.("stage-health")["fetch-depth"].to_s == "0"
  # migrate／deploy
  mr = runs_of.("migrate").join("\n")
  err.("migrate 必須套用 production migration") unless mr =~ /^npx wrangler d1 migrations apply DB --env production --remote$/
  err.("migrations apply 只能出現一次") unless all_runs.join("\n").scan("migrations apply").size == 1
  need.("deploy", /^sh scripts\/retry-on-timeout\.sh npx wrangler deploy --env production --var APP_VERSION:"\$version" --var GIT_SHA:"\$GITHUB_SHA"$/, "部署指定 production、注入版本與 sha,且經逾時重試")
  need.("deploy", /version="\$\(node -p "require\('\.\/package\.json'\)\.version"\)"/, "正式版本取 package.json")
  all_runs.flat_map { |r| r.lines.map(&:strip) }.each { |l| err.("wrangler 指令必須帶 --env production:#{l}") if l =~ /wrangler\s+(deploy|d1)/ && l !~ /--env production/ }
  all_runs.each { |r| err.("production 不用 stage 的 beta 版本算法") if r.include?("beta-version.sh") }
  # post-check／release
  need.("post-check", /worker-origin\.sh production/, "production 的 health")
  need.("post-check", /check-health\.sh .*--sha "\$GITHUB_SHA"/, "health 檢查核對 sha")
  need.("post-check", /--version "\$version"/, "health 檢查核對版本")
  need.("github-release", /gh release view/, "已存在就略過")
  need.("github-release", /changelog-section\.sh/, "說明取自 CHANGELOG")
  need.("github-release", /^gh release create "v\$version" --target "\$GITHUB_SHA" /, "建立 Release 並指定 commit")
  err.("github-release 需要 contents: write(只在這個 job)") unless jobs.dig("github-release", "permissions") == { "contents" => "write" }
  (order - ["github-release"]).each { |j| err.("job #{j} 不可有 contents: write") if jobs.dig(j, "permissions").is_a?(Hash) && jobs.dig(j, "permissions")["contents"] == "write" }
  # Cloudflare 憑證只在 migrate 與 deploy
  (order - %w[migrate deploy]).each do |j|
    (jobs.dig(j, "steps") || []).each { |s| err.("job #{j} 不可以拿到 Cloudflare 憑證") if s["env"].is_a?(Hash) && s["env"].keys.any? { |k| k.to_s.start_with?("CLOUDFLARE_") } }
  end
end

if errors.empty? then exit 0 else warn errors.uniq; exit 1 end
