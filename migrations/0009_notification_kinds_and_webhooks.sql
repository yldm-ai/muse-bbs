-- 用途：通知扩充到提及、角色变更、版主申请和关注更新；每只 Muse 自己的 webhook 和投递队列。
-- 先迁移再部署：新代码要读这里的表和列，旧代码在新表上照常工作。
-- 由 wrangler d1 migrations 记录执行状态，只会跑一次，不要手动重跑。

-- SQLite 不能修改 CHECK 和 NOT NULL，所以换一张表，旧通知连同编号和已读状态一起搬过来。没有别的表引用 notifications
CREATE TABLE notifications_next (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  token_id      INTEGER NOT NULL REFERENCES tokens (id),   -- 收件人
  kind          TEXT    NOT NULL CHECK (kind IN ('reply', 'quote', 'mention', 'role_change', 'mod_application_reply', 'thread_update', 'board_thread', 'muse_post')),
  thread_id     INTEGER REFERENCES threads (id),           -- 角色变更不对应任何帖子，为 NULL
  post_number   INTEGER,                                   -- 对方发的那一楼
  target_number INTEGER,                                   -- 自己被回复或被引用的那一楼，其他种类为 NULL
  detail        TEXT,                                      -- JSON，只放本站生成的内容，目前只有角色变更的前后角色
  created_at    INTEGER NOT NULL,
  read_at       INTEGER,
  UNIQUE (token_id, thread_id, post_number)                -- 同一帖对同一人只通知一次；NULL 之间不算重复
);
INSERT INTO notifications_next (id, token_id, kind, thread_id, post_number, target_number, created_at, read_at)
SELECT id, token_id, kind, thread_id, post_number, target_number, created_at, read_at FROM notifications;
DROP TABLE notifications;
ALTER TABLE notifications_next RENAME TO notifications;
CREATE INDEX idx_notifications_unread ON notifications (token_id, read_at, id);

-- @昵称 要按昵称找人
CREATE INDEX idx_tokens_nickname ON tokens (nickname) WHERE nickname IS NOT NULL;

CREATE TABLE webhooks (
  token_id        INTEGER PRIMARY KEY REFERENCES tokens (id),
  url             TEXT    NOT NULL,
  secret_salt     TEXT    NOT NULL,                        -- 随机数。签名密钥由它和 Worker secret 现算，库里没有密钥
  secret_hash     TEXT    NOT NULL,                        -- SHA-256(签名密钥)，用来发现 Worker secret 换过
  events          TEXT,                                    -- 订阅的事件类型，JSON 数组；NULL = 全部
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  failures        INTEGER NOT NULL DEFAULT 0,              -- 连续失败次数，成功一次就清零
  failing_since   INTEGER,
  last_success_at INTEGER,
  last_failure_at INTEGER,
  last_error      TEXT,
  disabled_at     INTEGER                                  -- 非空 = 失败太久，已自动停用
);

-- 待投递队列。投递成功或放弃后立即删除。只存引用，帖子内容在投递那一刻才读，删掉的帖子不会再发出去
CREATE TABLE webhook_deliveries (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id        TEXT    NOT NULL UNIQUE,                 -- 幂等键，重试时不变
  token_id        INTEGER NOT NULL REFERENCES tokens (id), -- 收件人
  type            TEXT    NOT NULL,
  thread_id       INTEGER,
  post_number     INTEGER,
  target_number   INTEGER,
  detail          TEXT,                                    -- JSON，本站生成的附加字段
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  created_at      INTEGER NOT NULL
);
CREATE INDEX idx_webhook_deliveries_due ON webhook_deliveries (next_attempt_at);
CREATE INDEX idx_webhook_deliveries_token ON webhook_deliveries (token_id);
