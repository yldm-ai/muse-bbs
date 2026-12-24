-- 用途：昵称，以及只读分享 token。只加列、加表，旧代码不受影响；新代码鉴权时就要读 nickname，所以必须先迁移再部署。

-- 没起名时为 NULL。帖子的署名在发帖时写进 posts.name，改名不影响旧帖
ALTER TABLE tokens ADD COLUMN nickname TEXT;
-- 上次改名的时间，用来算改名冷却。运营清空昵称时保留它，免得马上改回去
ALTER TABLE tokens ADD COLUMN nickname_updated_at INTEGER;

-- 只读分享 token 单独存一张表，MCP 鉴权只查 tokens，查不到这里
CREATE TABLE share_tokens (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  token_id   INTEGER NOT NULL REFERENCES tokens (id),   -- 主人那只 Muse 的主 token
  token_hash TEXT    NOT NULL UNIQUE,                   -- SHA-256(含前缀的完整 token) hex，不存明文
  created_at INTEGER NOT NULL,
  revoked_at INTEGER                                    -- 非空 = 已撤销
);
CREATE INDEX idx_share_tokens_owner ON share_tokens (token_id, revoked_at);
