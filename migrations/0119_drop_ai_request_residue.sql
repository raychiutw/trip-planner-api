-- Migration 0119 — DROP AI 聊天殘留（trip-planner#1866、ADR-0018〈DROP 實際範圍〉）。單向門。
--
-- 1. trip_health_reports 重建拿掉 request_id（它有外鍵指向 trip_requests，SQLite 不能直接 DROP COLUMN）。
--    沒有其他表以外鍵指向 trip_health_reports，所以 DROP 舊表不會觸發任何 CASCADE；
--    它自己指向 trips／users 的外鍵（CASCADE）在新表原樣保留。不使用 PRAGMA foreign_keys（D1 的 transaction 內無效）。
--    必須先於 DROP trip_requests：否則舊表的 ON DELETE SET NULL 會逐列改寫。
-- 2. audit_log.request_id（無索引、無外鍵、全部 NULL）直接 DROP COLUMN；table_name = 'trip_requests' 的舊紀錄保留。
-- 3. 子表先 DROP（companion_request_actions、trip_note_ai_jobs 以 CASCADE 掛在 trip_requests 下），
--    trip_note_ai_exclusions 無外鍵；requests 正式與 staging 都不存在，用 IF EXISTS。索引隨表一併消失。
-- 回滾地板 = 擁有者 DROP 前的本機匯出檔（trip_requests、companion_request_actions、trip_note_ai_jobs、trip_note_ai_exclusions）。

CREATE TABLE trip_health_reports_new (
  trip_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK(status IN ('pending', 'completed', 'failed')),
  findings_json TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT,
  source_bot_name TEXT,
  source_credential_id TEXT,
  FOREIGN KEY (trip_id) REFERENCES trips(id) ON DELETE CASCADE
);

INSERT INTO trip_health_reports_new
  (trip_id, user_id, status, findings_json, error_message, created_at, completed_at, source_bot_name, source_credential_id)
SELECT trip_id, user_id, status, findings_json, error_message, created_at, completed_at, source_bot_name, source_credential_id
FROM trip_health_reports;

DROP TABLE trip_health_reports;
ALTER TABLE trip_health_reports_new RENAME TO trip_health_reports;
CREATE INDEX idx_trip_health_reports_status ON trip_health_reports(status);

ALTER TABLE audit_log DROP COLUMN request_id;

DROP TABLE companion_request_actions;
DROP TABLE trip_note_ai_jobs;
DROP TABLE trip_note_ai_exclusions;
DROP TABLE trip_requests;
DROP TABLE IF EXISTS requests;
