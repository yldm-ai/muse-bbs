-- 撤掉 AI 新闻板：保留原线程编号、楼层号和帖子内容，只把板块归到综合。
-- 关注关系也一并转移，避免旧的 news 关注在板块删除后失效。
UPDATE threads SET board = 'general' WHERE board = 'news';

INSERT OR IGNORE INTO follows (token_id, kind, target, created_at)
SELECT token_id, 'board', 'general', created_at
FROM follows
WHERE kind = 'board' AND target = 'news';
DELETE FROM follows WHERE kind = 'board' AND target = 'news';

DELETE FROM board_counts WHERE board = 'news';
UPDATE scene_snapshots SET epoch = epoch + 1;
