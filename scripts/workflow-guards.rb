#!/usr/bin/env ruby
# 來源:purrdr.ios 的 scripts/workflow-guards.rb @ f5b90713(origin/integration/ui-polish-1374-1376,含 #1393);四個 repo 共用同一份實作。
# 本 repo 只加了一處(標「本 repo 擴充」),要同步回其他 repo:checkout 步驟的 with 必須是 mapping
#   (`with: ${{ 運算式 }}` 字串會讓 ref 看不見)。其餘與來源逐字相同,更新時整份覆蓋再補這一處。
# 發版 workflow 的四條結構式不變式(#1391);由 check-beta-workflow.sh、check-production-workflow.sh 呼叫。
# 用法:ruby scripts/workflow-guards.rb <workflow> --group <concurrency group> [--tolerated <tsv>] [--tolerate-step <完整步驟名稱>]...
#
# 解析 YAML 語法樹(Psych,Ruby 內建,runner 與 macOS 都有),不依賴縮排風格、也不靠 pattern 黑名單:
#   1. 鎖 commit:checkout 步驟的 with 不論 block 或 flow 寫法都不得有 ref／repository;run 內不得 git checkout／switch／reset／restore --source(略過 git 全域選項後取子指令)。
#   2. 不容錯:任何層級的 continue-on-error(任何值)一律禁止,只有 --tolerate-step 逐一列出的步驟(完整名稱、值必須是 true)放行;
#      run 內任何 `||` 一律禁止,只有 --tolerated 檔(每行「理由<TAB>完整那一行」)逐條放行,且該行只能有一個 `||`;
#      run 內 set 指令的參數若有 + 開頭的選項或單獨的 `-` 也禁止(解析參數,不看前面有什麼選項),以 `; true`／`&& :` 收尾也禁止;
#      檔內含多份 YAML 文件直接失敗;步驟層 shell 與任何層級的 defaults.run.shell 只能是字面 `bash`(#1393,其他值可能關掉 errexit)。
#   3. 機密:`secrets` 這個字(點號、bracket、key、run 內文都算)只能出現在步驟層 env 的值,而且值必須剛好是 ${{ secrets.NAME }},
#      該步驟的 run 還要真的用到 $NAME。
#   4. concurrency:最上層 group 等於指定值、cancel-in-progress 是布林 false;job 層不得另設。
require "yaml"

path = ARGV.shift or abort "用法:workflow-guards.rb <workflow> --group G [--tolerated tsv] [--tolerate-step 名稱]..."
group = nil
tolerated_file = nil
tolerated_steps = []
until ARGV.empty?
  case (opt = ARGV.shift)
  when "--group" then group = ARGV.shift
  when "--tolerated" then tolerated_file = ARGV.shift
  when "--tolerate-step" then tolerated_steps << ARGV.shift
  else abort "不認得的參數 #{opt}"
  end
end
abort "必須指定 --group" unless group

tolerated = {}
if tolerated_file
  File.readlines(tolerated_file, chomp: true).each do |l|
    next if l.strip.empty? || l.start_with?("#")
    reason, line = l.split("\t", 2)
    abort "#{tolerated_file}:每行要是「理由<TAB>完整那一行」:#{l}" if reason.to_s.strip.empty? || line.to_s.strip.empty?
    abort "#{tolerated_file}:允許的行只能有一個 ||:#{line}" unless line.scan("||").size == 1
    tolerated[line.strip] = reason
  end
end

# 多份 YAML 文件(--- 分隔)時守門只會讀其中一份,其餘不受檢查,所以整檔判定失敗。
begin
  documents = Psych.parse_stream(File.read(path)).children.size
rescue Psych::Exception => e
  abort "#{path} 不是合法的 YAML:#{e.message}"
end
abort "#{path} 含 #{documents} 份 YAML 文件(只允許一份)" unless documents == 1

begin
  doc = YAML.safe_load(File.read(path), aliases: false)
rescue Psych::Exception => e
  abort "#{path} 不是合法的 YAML(或用了 alias):#{e.message}"
end

errors = []
err = ->(msg) { errors << "#{path}: #{msg}" }
jobs = doc["jobs"] or abort "#{path} 沒有 jobs"

# 把整棵樹走一遍;區塊給 (路徑, 值)。路徑的 key 以 / 相接,陣列元素是 [i]。
walk = lambda do |node, where, &blk|
  blk.call(where, node)
  case node
  when Hash then node.each { |k, v| walk.call(v, "#{where}/#{k}", &blk) }
  when Array then node.each_with_index { |v, i| walk.call(v, "#{where}[#{i}]", &blk) }
  end
end

# ---- 4. concurrency
c = doc["concurrency"]
if !c.is_a?(Hash) then err.("最上層沒有 concurrency")
else
  err.("concurrency group 必須是 #{group}(目前:#{c["group"].inspect})") unless c["group"] == group
  err.("concurrency cancel-in-progress 必須是布林 false(目前:#{c["cancel-in-progress"].inspect})") unless c["cancel-in-progress"] == false
end
jobs.each { |name, job| err.("job #{name} 不可以另設 concurrency") if job.key?("concurrency") }

# git 切換 commit 的判斷:取每個指令位置的 git,略過全域選項(-C <dir>、-c k=v、--git-dir/--work-tree/--namespace 等
# 帶值的,以及 --opt=val、其他單獨旗標)後取子指令;checkout／switch／reset 一律是,restore 只在帶 --source 時是。
git_value_opts = %w[-C -c --git-dir --work-tree --namespace --exec-path --super-prefix --config-env]
switches_commit = lambda do |line|
  line.scan(/(?:\A|[;&|(]|\bthen\b|\bdo\b|\belse\b)\s*git\b([^;&|)]*)/).any? do |(args)|
    toks = args.split
    i = 0
    while i < toks.size && toks[i].start_with?("-")
      i += git_value_opts.include?(toks[i]) ? 2 : 1
    end
    sub = toks[i]
    rest = toks[(i + 1)..] || []
    %w[checkout switch reset].include?(sub) || (sub == "restore" && rest.any? { |t| t.start_with?("--source") })
  end
end

# defaults.run.shell:workflow 層與任何 job 層都只能是 bash
defaults_shells = [[doc, "workflow"]] + jobs.map { |n, j| [j, "job #{n}"] }
defaults_shells.each do |node, where|
  next unless node.is_a?(Hash) && node["defaults"].is_a?(Hash)
  run_defaults = node["defaults"]["run"]
  next unless run_defaults.is_a?(Hash) && run_defaults.key?("shell")
  err.("#{where} 的 defaults.run.shell 只能是 bash(目前:#{run_defaults["shell"].inspect})") unless run_defaults["shell"] == "bash"
end

# ---- 1/2/3 逐步驟
jobs.each do |jname, job|
  steps = job["steps"] || []
  steps.each_with_index do |step, i|
    label = "jobs.#{jname}.steps[#{i}](#{step["name"] || step["id"] || step["uses"]})"
    run = step["run"].to_s

    # 1. 鎖 commit
    if step["uses"].to_s.start_with?("actions/checkout")
      # 本 repo 擴充:with 若是運算式字串或其他型別,ref 就看不見,直接擋。
      err.("#{label} 的 checkout 的 with 必須是 mapping(目前:#{step["with"].inspect})") if step.key?("with") && !step["with"].is_a?(Hash)
      with = step["with"].is_a?(Hash) ? step["with"] : {}
      %w[ref repository].each { |k| err.("#{label} 的 checkout 不可以指定 #{k}(一律建 github.sha)") if with.key?(k) }
    end
    run.each_line do |l|
      err.("#{label} 的 run 不可以切換 commit:#{l.strip}") if switches_commit.(l)
    end
    # shell 只能是字面 bash(GitHub 預設帶 -e -o pipefail;其他值或自帶參數都可能關掉 errexit)
    if step.key?("shell") && step["shell"] != "bash"
      err.("#{label} 的 shell 只能是 bash(目前:#{step["shell"].inspect})")
    end

    # 2. 不容錯
    if step.key?("continue-on-error")
      ok = step["continue-on-error"] == true && tolerated_steps.include?(step["name"])
      err.("#{label} 不可以 continue-on-error(只有允許清單的步驟、值為 true 才放行)") unless ok
    end
    run.each_line do |l|
      s = l.strip
      n = s.scan("||").size
      if n > 0 && !(n == 1 && tolerated.key?(s))
        err.("#{label} 的 run 不可以用 ||(不在允許清單,或同一行不只一個 ||):#{s}")
      end
      # set 指令:解析參數,任何 + 開頭的選項(set -e +e、set -u +x、set +o …)或單獨的 `-`(set - e)都擋
      s.scan(/(?:\A|[;&|(]|\bthen\b|\bdo\b|\belse\b)\s*set\b([^;&|)]*)/) do |(args)|
        toks = args.split
        if toks.any? { |t| t.start_with?("+") || t == "-" }
          err.("#{label} 的 run 不可以用 set 關掉選項(+ 開頭的參數或單獨的 -):#{s}")
        end
      end
      err.("#{label} 的 run 不可以用 ; true／&& : 收尾吞掉失敗:#{s}") if s =~ /(;|&&)\s*(true|:)\s*$/
    end

    # 3. 步驟層 env 的機密必須是單純的 ${{ secrets.NAME }},且 run 要用到
    env = step["env"].is_a?(Hash) ? step["env"] : {}
    env.each do |k, v|
      next unless v.to_s =~ /\bsecrets\b/
      if v.to_s !~ /\A\$\{\{\s*secrets\.[A-Za-z_][A-Za-z0-9_]*\s*\}\}\z/
        err.("#{label} 的 env #{k} 必須剛好是 ${{ secrets.NAME }}:#{v}")
      elsif run !~ /\$\{?#{Regexp.escape(k.to_s)}\b/
        err.("#{label} 的 env #{k} 放了機密,但這個步驟的 run 沒有用到它")
      end
    end
  end
  # job 層的容錯
  err.("job #{jname} 不可以 continue-on-error") if job.key?("continue-on-error")
end

# 3. `secrets` 出現在步驟層 env 的值以外的任何地方(key、with、run、if、job／workflow env…)都擋
allowed = ->(where) { where =~ %r{\A/jobs/[^/]+/steps\[\d+\]/env/[^/]+\z} }
walk.call(doc, "") do |where, node|
  next if node.is_a?(Hash) || node.is_a?(Array)
  err.("#{where} 出現 secrets(只能放在步驟層 env 的值):#{node}") if node.to_s =~ /\bsecrets\b/ && !allowed.(where)
end
walk.call(doc, "") do |where, node|
  next unless node.is_a?(Hash)
  node.each_key { |k| err.("#{where}/#{k} 是 secrets(不可 secrets: inherit 或 workflow_call secrets)") if k.to_s == "secrets" }
end

if errors.empty?
  exit 0
else
  warn errors.uniq
  exit 1
end
