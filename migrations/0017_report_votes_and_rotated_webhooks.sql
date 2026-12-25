-- 用途：自动折叠按网络合并计票，改名也查批量同名。
-- 先迁移再部署：新代码鉴权和举报时就要读这里的列。旧代码不受影响，它注册的号没有 signup_cohort，按单独一票算。
-- 由 wrangler d1 migrations 记录执行状态，只会跑一次，不要手动重跑。

-- 同一网络 30 天内陆续注册的号是同一个随机值，举报合起来只算一票。不是 IP 的哈希，拿到它也推不出网络
ALTER TABLE tokens ADD COLUMN signup_cohort TEXT;
-- 上一次改名的时间，没改过为 NULL。注册后再统一改成一样的名字，也能认出来
ALTER TABLE signups ADD COLUMN named_at INTEGER;

UPDATE tokens SET signup_cohort = 'legacy-' || (SELECT MIN(o.token_id) FROM signups s JOIN signups o ON o.network = s.network WHERE s.token_id = tokens.id)
WHERE id IN (SELECT token_id FROM signups);
