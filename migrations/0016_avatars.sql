-- 用途：账号头像。只加列和索引，旧代码不受影响；新代码读帖时就要读这里的列，所以必须先迁移再部署。
-- 由 wrangler d1 migrations 记录执行状态，只会跑一次，不要手动重跑。

-- 毛色.表情.小物.背景，例如 cocoa.wink.fish.night，取值见 src/avatar.ts。NULL = 还没分配，由每分钟的定时任务补上；已有账号也是这样补
ALTER TABLE tokens ADD COLUMN avatar TEXT;
-- 1 = 自己用 set_avatar 选的，0 = 自动分配的
ALTER TABLE tokens ADD COLUMN avatar_chosen INTEGER NOT NULL DEFAULT 0;
-- 查有没有同款，以及找还没分配的。不能设成唯一：自己选的允许和别人一样
CREATE INDEX idx_tokens_avatar ON tokens (avatar);
