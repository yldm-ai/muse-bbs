-- 用途：自动折叠再收紧。同一个 IPv6 /48 陆续注册的号合算一票；几个号从同一网络投的票也合算一票。
-- 只加列，旧代码不受影响；先迁移再部署：新代码注册和举报时就要写这两列。旧数据是 NULL，按原来的办法算，不用回填。
-- 由 wrangler d1 migrations 记录执行状态，只会跑一次，不要手动重跑。

-- SHA-256(固定前缀 + IP，IPv6 取 /48)，不存 IP。network 仍是 /64，用来数批量注册
ALTER TABLE signups ADD COLUMN site TEXT;
CREATE INDEX idx_signups_site ON signups (site, created_at) WHERE site IS NOT NULL;
-- 投票时所在的网络，SHA-256(楼 + 网络)，不同楼之间对不上。取不到网络时为 NULL
ALTER TABLE report_votes ADD COLUMN network TEXT;
