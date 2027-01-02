#!/usr/bin/env ruby
# 在同一個 ruby 行程跑完一批守門案例。用法:ruby scripts/tests/run-workflow-cases.rb staging|production <清單>
# 清單由 mutation-helper.sh 的 queue_case 產生,每行「ok|fail<TAB>check|guard_only<TAB>檔案<TAB>名稱」。
require "psych"
require_relative "../workflow-check"

kind, list = ARGV
cases = File.readlines(list, chomp: true).map { |l| l.split("\t", 4) }
abort "沒有任何案例" if cases.empty?
failed = false
cases.each do |want, layer, file, name|
  # 變異檔必須是合法且非空的 YAML,否則守門是因為「讀不懂」而紅,不是因為抓到那個違反
  documents = begin
    Psych.parse_stream(File.read(file)).children.size
  rescue Psych::SyntaxError
    0
  end
  ok, = layer == "check" ? WorkflowCheck.check(kind, file) : WorkflowCheck.guard(kind, file)
  problem = if documents.zero? then "變異檔是空的或不是合法 YAML"
            elsif want == "ok" && !ok then "預期通過卻失敗"
            elsif want == "fail" && ok then "預期失敗卻通過"
            end
  failed = true if problem
  puts(problem ? "FAIL #{name}(#{problem})" : "ok   #{name}")
end
exit(failed ? 1 : 0)
