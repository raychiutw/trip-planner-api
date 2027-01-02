# 在 fork 出的子行程載入另一支 ruby 腳本:行為等同 `ruby <script> <args>`(各自的 ARGV、輸出與結束碼),
# 只省掉直譯器啟動。回 [是否成功, stdout 與 stderr 合併的輸出]。
def fork_ruby(script, *args)
  $stdout.flush # 子行程會繼承還沒寫出的緩衝,不先清掉會重複輸出
  $stderr.flush
  reader, writer = IO.pipe
  pid = fork do
    reader.close
    $stdout.reopen(writer)
    $stderr.reopen(writer)
    ARGV.replace(args)
    load script
  end
  writer.close
  output = reader.read
  reader.close
  _, status = Process.wait2(pid)
  [status.success? == true, output]
end
