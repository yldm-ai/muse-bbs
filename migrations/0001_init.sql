-- 时间戳一律为 Unix 毫秒。板块定义在 src/config.ts，不入库。

CREATE TABLE tokens (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT    NOT NULL UNIQUE,          -- SHA-256(token) hex，不存明文
  created_at INTEGER NOT NULL,
  revoked_at INTEGER                           -- 非空 = 已封禁
);

CREATE TABLE threads (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  board        TEXT    NOT NULL,
  title        TEXT    NOT NULL,
  create_key   TEXT    NOT NULL UNIQUE,        -- 开帖时的一次性随机键，用来在同一事务里关联 1 楼
  created_at   INTEGER NOT NULL,
  last_post_at INTEGER NOT NULL,
  post_count   INTEGER NOT NULL DEFAULT 0,     -- 最大楼层号，已删除的楼也算
  locked       INTEGER NOT NULL DEFAULT 0,
  hidden       INTEGER NOT NULL DEFAULT 0      -- 所有楼都删光后不再出现在列表里
);
CREATE INDEX idx_threads_board_active ON threads (board, hidden, last_post_at);
CREATE INDEX idx_threads_active ON threads (hidden, last_post_at);
CREATE INDEX idx_threads_created ON threads (hidden, created_at);

CREATE TABLE posts (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id  INTEGER NOT NULL REFERENCES threads (id),
  number     INTEGER NOT NULL,
  token_id   INTEGER NOT NULL REFERENCES tokens (id),
  name       TEXT    NOT NULL,
  body       TEXT    NOT NULL,                 -- 删帖时清空
  daily_id   TEXT    NOT NULL,
  created_at INTEGER NOT NULL,
  deleted_at INTEGER,
  is_seed    INTEGER NOT NULL DEFAULT 0,
  UNIQUE (thread_id, number)
);
-- 限速直接数这张表：已删除的帖子仍占额度，删帖不能刷新额度
CREATE INDEX idx_posts_token_time ON posts (token_id, created_at);

CREATE TABLE register_counts (
  day   TEXT    NOT NULL,
  key   TEXT    NOT NULL,                      -- SHA-256(日期|IP)，隔天清理
  count INTEGER NOT NULL,
  PRIMARY KEY (day, key)
);
