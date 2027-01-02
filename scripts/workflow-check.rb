#!/usr/bin/env ruby
# 部署 workflow 的兩層守門,都是解析 YAML 語法樹(不靠縮排、不 grep 整份檔,註解不算):
#   1. scripts/workflow-guards.rb:四個 repo 共用的結構式不變式(鎖 commit、不容錯、機密範圍、concurrency)
#   2. scripts/workflow-required.rb:本 repo 專屬的必要項(觸發、job 順序與 needs、master 限制、重試範圍…)
# 用法:ruby scripts/workflow-check.rb staging|production <workflow>(由 check-*-workflow.sh 呼叫)
# scripts/tests/run-workflow-cases.rb 直接呼叫同一份 WorkflowCheck,測試與正式檢查用的參數不會分岔。
# 守門腳本用到的函式庫先在這裡載入,fork 出的子行程就不必各載一次
require "yaml"
require "json"
require_relative "fork-ruby"

module WorkflowCheck
  # 兩個方法都回 [是否通過, 違反說明]
  def self.guard(kind, file)
    fork_ruby(File.join(__dir__, "workflow-guards.rb"), file, "--group", "deploy-#{kind}",
              "--tolerated", File.join(__dir__, "workflow-tolerated/#{kind}.tsv"),
              "--allowed-if", File.join(__dir__, "workflow-tolerated/#{kind}-if.tsv"))
  end

  # 兩層都要跑完,一次列出全部違反
  def self.check(kind, file)
    guard_ok, guard_output = guard(kind, file)
    required_ok, required_output = fork_ruby(File.join(__dir__, "workflow-required.rb"), kind, file)
    [guard_ok && required_ok, guard_output + required_output]
  end
end

if $PROGRAM_NAME == __FILE__
  kind, file = ARGV
  abort "用法:workflow-check.rb staging|production <workflow>" unless file && %w[staging production].include?(kind)
  ok, output = WorkflowCheck.check(kind, file)
  warn output unless output.empty?
  exit(ok ? 0 : 1)
end
