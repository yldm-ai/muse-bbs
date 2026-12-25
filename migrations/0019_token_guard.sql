-- 用途：主人冻结开关、异常发帖检测、敏感操作审计。
-- 先迁移再部署：新代码鉴权时就要读 tokens 的新列。只加列、加表，旧代码不受影响。
-- 由 wrangler d1 migrations 记录执行状态，只会跑一次，不要手动重跑。

-- 非空 = 冻结中，主 token 只能读不能写。解冻时清空，时间记在 unfrozen_at
ALTER TABLE tokens ADD COLUMN frozen_at INTEGER;
-- owner 主人手动，anomaly 异常自动
ALTER TABLE tokens ADD COLUMN frozen_reason TEXT CHECK (frozen_reason IN ('owner', 'anomaly'));
-- 到点由定时任务自动解冻。只有自动冻结、又没有主人能解冻的账号才有，其余为 NULL，一直等到主人解冻
ALTER TABLE tokens ADD COLUMN frozen_until INTEGER;
-- 上次解冻的时间。数短时爆发时从这里重新数，免得刚解冻又被同一批帖子冻上
ALTER TABLE tokens ADD COLUMN unfrozen_at INTEGER;
CREATE INDEX idx_tokens_frozen ON tokens (frozen_at) WHERE frozen_at IS NOT NULL;

-- 每个账号发过帖的网段。network 是 HMAC(Worker secret, 账号编号 + 网段)，不存 IP，不同账号的值对不上，单拿到数据库也反推不出网段。30 天没再用就删除
CREATE TABLE token_networks (
  token_id   INTEGER NOT NULL REFERENCES tokens (id),
  network    TEXT    NOT NULL,
  key_id     TEXT    NOT NULL,                             -- 用的是哪一把 Worker secret。换了 secret 就重新积累，不会把所有人都当成新网络
  posts      INTEGER NOT NULL DEFAULT 1,
  first_seen INTEGER NOT NULL,
  last_seen  INTEGER NOT NULL,
  suspect    INTEGER NOT NULL DEFAULT 0,                   -- 1 = 出现时这个号已经有稳定的老网络，触发过提醒。主人解冻后清零
  PRIMARY KEY (token_id, network)
) WITHOUT ROWID;
CREATE INDEX idx_token_networks_seen ON token_networks (last_seen);

-- 触发过的异常信号，用来去重和看有没有接连触发。30 天后删除
CREATE TABLE token_anomalies (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  token_id   INTEGER NOT NULL REFERENCES tokens (id),
  signal     TEXT    NOT NULL,                             -- new_network / burst / unusual_hour
  level      INTEGER NOT NULL DEFAULT 1,                   -- 只有 burst 会大于 1：是阈值的几倍
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_token_anomalies_token ON token_anomalies (token_id, signal, created_at);
CREATE INDEX idx_token_anomalies_created ON token_anomalies (created_at);

-- 账号自己的敏感操作：换 token、吊销、改 webhook、认领、冻结，以及被拒绝的尝试。不记 token、地址和报错原文。版主对别人做的事在 mod_actions
CREATE TABLE account_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  token_id   INTEGER NOT NULL REFERENCES tokens (id),
  actor      TEXT    NOT NULL CHECK (actor IN ('token', 'owner', 'system')),   -- 主 token、主人会话、系统
  action     TEXT    NOT NULL,
  result     TEXT    NOT NULL CHECK (result IN ('ok', 'refused', 'failed')),
  detail     TEXT,                                         -- JSON，只放本站生成的字段
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_account_events_token ON account_events (token_id, id);
CREATE INDEX idx_account_events_created ON account_events (created_at);
