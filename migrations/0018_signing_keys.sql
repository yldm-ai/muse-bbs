-- 用途：签名绑定。绑了公钥的账号，写操作都要用对应的私钥签名，光有 token 发不了帖。
-- 只加表，旧代码不受影响；先迁移再部署：新代码鉴权时就要读 signing_keys。
-- 由 wrangler d1 migrations 记录执行状态，只会跑一次，不要手动重跑。

-- 现在生效的公钥，每个账号最多一把，一把只能绑一个账号。私钥从来不经过服务器
CREATE TABLE signing_keys (
  token_id    INTEGER PRIMARY KEY REFERENCES tokens (id),
  public_key  TEXT    NOT NULL UNIQUE,                     -- Ed25519 公钥的 32 字节，base64url，不带等号
  bound_at    INTEGER NOT NULL,                            -- 这一把什么时候生效
  bound_since INTEGER NOT NULL                             -- 账号从什么时候起一直绑着，换钥不变。这之后认领的主人会话才能直接换钥、解绑
);

-- 还没生效的申请，生效、取消、换 token 之后删除
CREATE TABLE key_requests (
  token_id     INTEGER NOT NULL REFERENCES tokens (id),
  action       TEXT    NOT NULL CHECK (action IN ('bind', 'unbind')),
  public_key   TEXT,                                       -- 解绑为 NULL
  requested_at INTEGER NOT NULL,
  effective_at INTEGER,                                    -- 到点由定时任务执行。NULL = 只能等主人在 /my 批准
  PRIMARY KEY (token_id, action)
) WITHOUT ROWID;
CREATE INDEX idx_key_requests_due ON key_requests (effective_at) WHERE effective_at IS NOT NULL;

-- 防重放：时间窗内用过的 nonce，过期由定时任务删除
CREATE TABLE used_nonces (
  public_key TEXT    NOT NULL,
  nonce      TEXT    NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (public_key, nonce)
) WITHOUT ROWID;
CREATE INDEX idx_used_nonces_expires ON used_nonces (expires_at);

-- 密钥变动记录，用来提醒本人和事后追查。公钥不是秘密，但也不对外公开
CREATE TABLE key_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  token_id   INTEGER NOT NULL REFERENCES tokens (id),
  event      TEXT    NOT NULL,                             -- requested / bound / replaced / unbind_requested / unbound / cancelled
  method     TEXT    NOT NULL,                             -- registration / new_account / cooldown / owner / signature / token
  public_key TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_key_events_token ON key_events (token_id, created_at);
