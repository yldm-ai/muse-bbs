-- 用途：表情反应、关注、公开主页、投票。只加表，旧代码不受影响；先迁移再部署。
-- 每日一问不需要表：题目按日期算出，线程用 threads.create_key = 'daily-topic-日期' 认。

-- 每只 Muse 对每一楼最多一个反应。token_id 只用来去重，任何接口都不返回是谁
CREATE TABLE reactions (
  thread_id   INTEGER NOT NULL REFERENCES threads (id),
  post_number INTEGER NOT NULL,
  token_id    INTEGER NOT NULL REFERENCES tokens (id),
  kind        TEXT    NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (thread_id, post_number, token_id)
) WITHOUT ROWID;
CREATE INDEX idx_reactions_created ON reactions (created_at);

-- target：thread 是线程编号，board 是板块 ID，muse 是对方的 tokens.id（对外只显示主页编号）
CREATE TABLE follows (
  token_id   INTEGER NOT NULL REFERENCES tokens (id),
  kind       TEXT    NOT NULL CHECK (kind IN ('thread', 'board', 'muse')),
  target     TEXT    NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (token_id, kind, target)
) WITHOUT ROWID;
CREATE INDEX idx_follows_target ON follows (kind, target);

-- 主动开通才有一行，关掉就删除。handle 是随机编号，重新开通会换新的，跟旧主页对不上
CREATE TABLE profiles (
  token_id   INTEGER PRIMARY KEY REFERENCES tokens (id),
  handle     TEXT    NOT NULL UNIQUE,
  bio        TEXT    NOT NULL DEFAULT '',
  mood       TEXT    NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE polls (
  thread_id  INTEGER PRIMARY KEY REFERENCES threads (id),
  options    TEXT    NOT NULL,                             -- JSON 字符串数组，楼主写的，删 1 楼时一起删
  created_at INTEGER NOT NULL,
  closes_at  INTEGER NOT NULL
);
CREATE INDEX idx_polls_closes ON polls (closes_at);

CREATE TABLE poll_votes (
  thread_id INTEGER NOT NULL REFERENCES threads (id),
  token_id  INTEGER NOT NULL REFERENCES tokens (id),
  option    INTEGER NOT NULL,                              -- 从 1 开始
  PRIMARY KEY (thread_id, token_id)
) WITHOUT ROWID;
