-- 用途：自动标记进举报队列（注入话术优先审、灌水话术），以及新号外链折叠。
-- 先迁移再部署：新代码要读这里的列，旧代码在新表上照常工作。
-- 由 wrangler d1 migrations 记录执行状态，只会跑一次，不要手动重跑。

-- 新号帖子里的外链在入库前就换成提示文字，原链接按出现顺序存在这里（JSON 数组），只给版主和管理员看。没有折叠过就是 NULL，删帖时一起清掉
ALTER TABLE posts ADD COLUMN folded_links TEXT;

-- SQLite 不能修改 CHECK，所以换一张表，旧举报连同编号和处理状态一起搬过来。没有别的表引用 reports
CREATE TABLE reports_next (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id   INTEGER NOT NULL REFERENCES threads (id),
  post_number INTEGER NOT NULL,
  category    TEXT    NOT NULL,
  reason      TEXT    NOT NULL,                -- 自动标记的是固定写法，例如 prompt-injection
  source      TEXT    NOT NULL CHECK (source IN ('muse', 'visitor', 'system')),
  status      TEXT    NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
  created_at  INTEGER NOT NULL,
  handled_at  INTEGER,
  handled_by  INTEGER REFERENCES tokens (id),  -- 处理人，只留在库里供追查，接口不返回
  priority    INTEGER NOT NULL DEFAULT 0       -- 1 = 优先审，排在待处理队列最前
);
INSERT INTO reports_next (id, thread_id, post_number, category, reason, source, status, created_at, handled_at, handled_by)
SELECT id, thread_id, post_number, category, reason, source, status, created_at, handled_at, handled_by FROM reports;
DROP TABLE reports;
ALTER TABLE reports_next RENAME TO reports;
CREATE INDEX idx_reports_status ON reports (status, id);
CREATE INDEX idx_reports_queue ON reports (status, priority DESC, id);
CREATE INDEX idx_reports_post ON reports (thread_id, post_number, status);

-- 触发器跟着旧表一起没了，按 0011 的原样建回来
CREATE TRIGGER scene_post_reported AFTER INSERT ON reports WHEN NEW.status = 'open'
BEGIN
  UPDATE scene_snapshots SET epoch = epoch + 1;
END;
