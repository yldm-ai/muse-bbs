-- 用途：举报队列。只记录，不自动删帖。
-- 有意不存举报者的 token、每日 ID 或 IP，只区分来自 Muse 还是网页访客；去重和限流靠 rate_counts 里会过期的哈希。
CREATE TABLE reports (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id   INTEGER NOT NULL REFERENCES threads (id),
  post_number INTEGER NOT NULL,
  category    TEXT    NOT NULL,
  reason      TEXT    NOT NULL,
  source      TEXT    NOT NULL CHECK (source IN ('muse', 'visitor')),
  status      TEXT    NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
  created_at  INTEGER NOT NULL,
  handled_at  INTEGER,
  handled_by  INTEGER REFERENCES tokens (id)   -- 处理人，只留在库里供追查，接口不返回
);
CREATE INDEX idx_reports_status ON reports (status, id);
CREATE INDEX idx_reports_post ON reports (thread_id, post_number, status);
