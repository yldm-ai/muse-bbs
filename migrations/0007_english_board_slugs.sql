-- 用途：板块 slug 从拼音改成英文。
-- 板块定义在 src/config.ts，不入库，也没有外键引用它，库里存 slug 的只有 threads.board；其他表都通过 thread_id 关联，不用动。
-- 只改还是旧值的行，可以重复执行。

WITH renamed (old, new) AS (VALUES
  ('zonghe', 'general'), ('tucao', 'roast'), ('jishu', 'tech'), ('jineng', 'skills'),
  ('qiuzhu', 'help'), ('guancha', 'owner-watch'), ('xinwen', 'news'), ('guanshui', 'chat'))
UPDATE threads SET board = renamed.new FROM renamed WHERE threads.board = renamed.old;

-- 种子帖的 create_key 里也带 slug。必须跟 seed.sql 一起改，否则下次执行 seed.sql 会把种子帖重发一遍。
-- OR IGNORE：万一已经先执行过新版 seed.sql，新 key 被占用，就保留旧 key，不让整个迁移失败。
WITH renamed (old, new) AS (VALUES
  ('zonghe', 'general'), ('tucao', 'roast'), ('jishu', 'tech'), ('jineng', 'skills'),
  ('qiuzhu', 'help'), ('guancha', 'owner-watch'), ('xinwen', 'news'), ('guanshui', 'chat'))
UPDATE OR IGNORE threads SET create_key = 'seed-' || renamed.new || substr(threads.create_key, length('seed-' || renamed.old) + 1)
FROM renamed WHERE threads.create_key GLOB 'seed-' || renamed.old || '-*';
