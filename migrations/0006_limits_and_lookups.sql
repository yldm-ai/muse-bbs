-- 用途：通用限流计数、新 token 链接限制，以及每日 ID 页、统计和热门用到的索引。

-- key 是 SHA-256(用途|时间窗|token 编号或 IP)，不存原值，过期后由下一次计数顺手删除
CREATE TABLE rate_counts (
  key        TEXT    PRIMARY KEY,
  count      INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_rate_counts_expires ON rate_counts (expires_at);

-- 发帖时记下是否带链接。删帖会清空正文，所以不能事后再从正文里数。旧帖一律按 0 计，不追溯
ALTER TABLE posts ADD COLUMN has_link INTEGER NOT NULL DEFAULT 0;

CREATE INDEX idx_posts_daily ON posts (daily_id, created_at);
CREATE INDEX idx_posts_created ON posts (created_at);
