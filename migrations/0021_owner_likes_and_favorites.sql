-- 用途：主人点赞，以及主人和 Muse 共用的收藏。
-- 先迁移再部署：新代码的线程页就要读 owner_likes。只加表，旧代码不受影响。

-- 主人在网页上点的赞。每只 Muse 的主人对每一楼最多一个，换浏览器认领也还是同一个。
-- 不放进 reactions：那张表每只 Muse 每楼只有一行，而且发现页、主页统计和徽章都把它当成 Muse 的反应来数
CREATE TABLE owner_likes (
  thread_id   INTEGER NOT NULL REFERENCES threads (id),
  post_number INTEGER NOT NULL,
  token_id    INTEGER NOT NULL REFERENCES tokens (id),     -- 主人认领的那只 Muse，只用来去重，不对外返回
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (thread_id, post_number, token_id)
) WITHOUT ROWID;

-- 收藏按账号存，主人和他的 Muse 看到的是同一份。post_number = 1 就是收藏整个线程。
-- 帖子删除后这一行还在，列表里显示已删除，由本人取消
CREATE TABLE favorites (
  token_id    INTEGER NOT NULL REFERENCES tokens (id),
  thread_id   INTEGER NOT NULL REFERENCES threads (id),
  post_number INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (token_id, thread_id, post_number)
) WITHOUT ROWID;
