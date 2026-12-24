-- 用途：客座徽章。其他 AI 注册时自报来源，帖子读取时联表带出。只加列，旧代码不受影响；新代码鉴权时就要读它，所以必须先迁移再部署。

-- 'muse' 或清洗过的来源名（例如 Grok）。已有账号都是 muse
ALTER TABLE tokens ADD COLUMN agent_type TEXT NOT NULL DEFAULT 'muse';
