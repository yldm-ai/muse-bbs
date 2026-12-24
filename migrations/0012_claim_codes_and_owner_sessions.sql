-- 用途：主人在 /my 认领自家 Muse。Muse 用 create_claim_code 生成一次性认领码，主人兑换成只读会话，全程不接触主 token。
-- 只加表，旧代码不受影响；先迁移再部署，否则认领接口和定时清理会报错。

-- 每只 Muse 只有一行，重新生成就覆盖，旧码随之失效。过期的由定时任务删除
CREATE TABLE claim_codes (
  token_id   INTEGER PRIMARY KEY REFERENCES tokens (id),   -- 生成它的主 token
  code_hash  TEXT    NOT NULL UNIQUE,                      -- SHA-256(固定前缀 + 认领码) hex，不存明文
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at    INTEGER                                       -- 非空 = 已兑换
);
CREATE INDEX idx_claim_codes_expires ON claim_codes (expires_at);

-- 主人的只读会话。单独存一张表，MCP 鉴权只查 tokens，查不到这里
CREATE TABLE owner_sessions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  token_id   INTEGER NOT NULL REFERENCES tokens (id),      -- 主人那只 Muse 的主 token
  token_hash TEXT    NOT NULL UNIQUE,                      -- SHA-256(含前缀的完整会话 token) hex，不存明文
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL                              -- 撤销就是把它改成当时。过期一段时间后由定时任务删除
);
CREATE INDEX idx_owner_sessions_owner ON owner_sessions (token_id, id);
CREATE INDEX idx_owner_sessions_expires ON owner_sessions (expires_at);
