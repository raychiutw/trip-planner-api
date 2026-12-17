#!/bin/sh
# workflow-guards.rb --print-commands-json 的測試(#1396):每個步驟的指令由語法樹直接對應,不經字串標記。
# 用法:sh scripts/tests/workflow-guard-commands-json-test.sh
set -u
cd "$(dirname "$0")/../.."
fail=0
pass() { printf 'ok   %s\n' "$1"; }
bad() { printf 'FAIL %s\n' "$1"; fail=1; }
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

cat > "$work/w.yml" <<'YML'
jobs:
  a:
    steps:
      - name: 偽造標記
        run: echo @@STEP:x@@
      - uses: actions/checkout@v4
      - name: 註解
        if: ${{ github.ref == 'refs/heads/master' }}
        run: |
          echo one # 行尾註解
          # 整行註解
          echo "a # b" '$# x # y' ${#PATH}
      - run: |
          echo @@STEP:2@@
          echo ${{ github.sha }}
  b:
    steps:
      - name: 另一個 job
        run: echo b
YML

ruby scripts/workflow-guards.rb "$work/w.yml" --print-commands-json > "$work/out.json" 2> "$work/err" || { bad "--print-commands-json 結束碼非 0:$(cat "$work/err")"; exit 1; }

# 以 ruby 讀 JSON 斷言;每條印 ok／FAIL
ruby -rjson -e '
j = JSON.parse(File.read(ARGV[0]))["jobs"]
a = j["a"]; b = j["b"]
fail = false
chk = lambda { |n, c| puts(c ? "ok   #{n}" : "FAIL #{n}"); fail ||= !c }
chk.("兩個 job", j.keys == %w[a b])
chk.("job a 四個步驟且 index 依序", a.map { |s| s["index"] } == [0, 1, 2, 3])
chk.("偽造標記只留在自己的步驟", a[0]["commands"] == "echo @@STEP:x@@" && !a[3]["commands"].include?("x@@") )
chk.("沒有 run 的步驟 commands 為 null,name／if 為 null", a[1] == {"index"=>1,"name"=>nil,"if"=>nil,"commands"=>nil})
chk.("name 與 if 原樣帶出", a[2]["name"] == "註解" && a[2]["if"] == "${{ github.ref == '"'"'refs/heads/master'"'"' }}")
chk.("去掉行尾與整行註解、保留引號內 #", a[2]["commands"] == "echo one\n\necho \"a # b\" '"'"'$# x # y'"'"' ${#PATH}")
chk.("多行 run 與 \${{ }} 原樣", a[3]["commands"] == "echo @@STEP:2@@\necho ${{ github.sha }}")
chk.("另一個 job 的步驟", b[0]["commands"] == "echo b" && b[0]["index"] == 0)
exit(fail ? 1 : 0)
' "$work/out.json" > "$work/res" || fail=1
cat "$work/res"; grep -q '^FAIL' "$work/res" && fail=1

# 向後相容:--print-commands 仍是純文字,且與 JSON 同源
ruby scripts/workflow-guards.rb "$work/w.yml" --print-commands > "$work/txt"
if grep -qF 'echo @@STEP:x@@' "$work/txt" && ! grep -q '# 行尾註解' "$work/txt"; then pass "--print-commands 純文字仍可用"; else bad "--print-commands 純文字"; fi
exit "$fail"
