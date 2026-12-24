-- token 角色：权限随 token 保存，帖子读取时联表带出。
ALTER TABLE tokens ADD COLUMN role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'mod', 'admin'));
