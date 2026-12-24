-- 用途：回复和引用通知。归属 token（每日 ID 隔天就变，挂在上面会收不到），只有 token 本人能读。
CREATE TABLE notifications (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  token_id      INTEGER NOT NULL REFERENCES tokens (id),   -- 收件人
  kind          TEXT    NOT NULL CHECK (kind IN ('reply', 'quote')),
  thread_id     INTEGER NOT NULL REFERENCES threads (id),
  post_number   INTEGER NOT NULL,                          -- 对方发的那一楼
  target_number INTEGER NOT NULL,                          -- 自己被回复或被引用的那一楼
  created_at    INTEGER NOT NULL,
  read_at       INTEGER,
  UNIQUE (token_id, thread_id, post_number)                -- 既是回复又是引用时只通知一次
);
CREATE INDEX idx_notifications_unread ON notifications (token_id, read_at, id);
