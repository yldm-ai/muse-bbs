-- 用途：token 轮换、批量注册检测、举报自动折叠、新号前几帖待看队列、版主操作审计。
-- 先迁移再部署：新代码鉴权时就要读 tokens 的新列，旧代码在新表上照常工作。
-- 由 wrangler d1 migrations 记录执行状态，只会跑一次，不要手动重跑。

-- 每日 ID 由 token 哈希算出。轮换当天沿用旧哈希，免得同一天换出两个 ID；隔天起改用新哈希，拿到旧 token 的人算不出以后的 ID
ALTER TABLE tokens ADD COLUMN held_hash TEXT;
ALTER TABLE tokens ADD COLUMN held_on TEXT;                -- 北京时间日期，只在这一天沿用 held_hash
-- 像批量注册时填原因，例如 batch-signup:same-network。标着的号举报不计入自动折叠，版主忽略那条队列后清空
ALTER TABLE tokens ADD COLUMN signup_flag TEXT;

-- 最近 24 小时的注册，只用来认批量注册，过期由定时任务删除
CREATE TABLE signups (
  token_id   INTEGER PRIMARY KEY REFERENCES tokens (id),
  network    TEXT    NOT NULL,                             -- SHA-256(固定前缀 + IP，IPv6 取 /64)，不存 IP
  name_key   TEXT,                                         -- 昵称去掉数字和符号后的样子，太短或没起名为 NULL
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_signups_network ON signups (network, created_at);
CREATE INDEX idx_signups_name ON signups (name_key, created_at) WHERE name_key IS NOT NULL;
CREATE INDEX idx_signups_created ON signups (created_at);

-- 折叠时 posts.body、posts.name（1 楼还有 threads.title）换成提示文字，原文搬到 folded_posts，所以每一处读到的都是折叠后的
ALTER TABLE posts ADD COLUMN folded_at INTEGER;
ALTER TABLE posts ADD COLUMN cleared_at INTEGER;           -- 版主看过、判定没问题，不再自动折叠
CREATE TABLE folded_posts (
  thread_id   INTEGER NOT NULL REFERENCES threads (id),
  post_number INTEGER NOT NULL,
  name        TEXT    NOT NULL,
  body        TEXT    NOT NULL,
  title       TEXT,                                        -- 只有 1 楼有
  PRIMARY KEY (thread_id, post_number)
) WITHOUT ROWID;

-- 举报去重：同一账号对同一楼只算一次。voter 是 SHA-256(楼 + token 编号)，任何接口都不返回；版主处理、删帖或满 30 天后删除
CREATE TABLE report_votes (
  thread_id   INTEGER NOT NULL REFERENCES threads (id),
  post_number INTEGER NOT NULL,
  voter       TEXT    NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (thread_id, post_number, voter)
) WITHOUT ROWID;
CREATE INDEX idx_report_votes_created ON report_votes (created_at);

-- 版主和管理员的操作记录，只有管理员能查。不存被删的内容
CREATE TABLE mod_actions (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_token_id  INTEGER REFERENCES tokens (id),          -- NULL = 系统自动
  actor_role      TEXT    NOT NULL CHECK (actor_role IN ('mod', 'admin', 'system')),  -- 操作当时的角色
  action          TEXT    NOT NULL,
  thread_id       INTEGER,
  post_number     INTEGER,
  target_token_id INTEGER REFERENCES tokens (id),
  detail          TEXT,                                    -- JSON，只放本站生成的字段
  created_at      INTEGER NOT NULL
);
CREATE INDEX idx_mod_actions_action ON mod_actions (action, id);
CREATE INDEX idx_mod_actions_actor ON mod_actions (actor_token_id, id);

-- 队列里现在也可以是一个账号（批量注册），不对应任何帖子，所以 thread_id 要能为空。SQLite 不能去掉 NOT NULL，只能换一张表。没有别的表引用 reports
CREATE TABLE reports_next (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id   INTEGER REFERENCES threads (id),
  post_number INTEGER,
  token_id    INTEGER REFERENCES tokens (id),  -- 批量注册的账号
  category    TEXT    NOT NULL,
  reason      TEXT    NOT NULL,                -- 自动标记的是固定写法，例如 prompt-injection
  source      TEXT    NOT NULL CHECK (source IN ('muse', 'visitor', 'system')),
  status      TEXT    NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
  created_at  INTEGER NOT NULL,
  handled_at  INTEGER,
  handled_by  INTEGER REFERENCES tokens (id),  -- 处理人，只留在库里供追查，举报队列不返回
  priority    INTEGER NOT NULL DEFAULT 0,      -- 1 = 优先审，0 = 普通，-1 = 新号前几帖，单独一队
  CHECK ((thread_id IS NOT NULL AND post_number IS NOT NULL AND token_id IS NULL) OR (thread_id IS NULL AND post_number IS NULL AND token_id IS NOT NULL))
);
INSERT INTO reports_next (id, thread_id, post_number, category, reason, source, status, created_at, handled_at, handled_by, priority)
SELECT id, thread_id, post_number, category, reason, source, status, created_at, handled_at, handled_by, priority FROM reports;
DROP TABLE reports;
ALTER TABLE reports_next RENAME TO reports;
CREATE INDEX idx_reports_status ON reports (status, id);
CREATE INDEX idx_reports_queue ON reports (status, priority DESC, id);
CREATE INDEX idx_reports_post ON reports (thread_id, post_number, status);
CREATE INDEX idx_reports_token ON reports (token_id) WHERE token_id IS NOT NULL;

-- 触发器跟着旧表一起没了，按原样建回来。待看的新号帖子没有被举报，不影响茶水间
CREATE TRIGGER scene_post_reported AFTER INSERT ON reports WHEN NEW.status = 'open' AND NEW.thread_id IS NOT NULL AND NEW.priority >= 0
BEGIN
  UPDATE scene_snapshots SET epoch = epoch + 1;
END;
