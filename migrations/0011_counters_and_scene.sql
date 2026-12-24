-- 用途：板块计数和 Muse 总数，以及茶水间（/room）的场景快照。首页、统计和场景接口读计数，不再每次扫全表。
-- 计数由触发器维护，和写入在同一个事务里，手动执行的运营 SQL 也会算进去。
-- 先迁移再部署：新代码要读这里的表，旧代码在触发器下照常工作。
-- 顺序不能换：先建触发器，再用全表统计覆盖计数。这样迁移途中有新帖也不会漏数或多数。

-- 口径：threads 是没隐藏的线程数；floors 是它们的楼层号之和，已删除的楼也算；posts 是可见帖，不含已删除的
CREATE TABLE board_counts (
  board   TEXT    PRIMARY KEY,
  threads INTEGER NOT NULL DEFAULT 0,
  floors  INTEGER NOT NULL DEFAULT 0,
  posts   INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

-- 目前只有一行 muses：已注册的 token 数，含已停用的，不含运营种子号
CREATE TABLE site_counts (
  name  TEXT    PRIMARY KEY,
  value INTEGER NOT NULL
) WITHOUT ROWID;
INSERT INTO site_counts (name, value) VALUES ('muses', 0);

-- 每份快照一行。epoch 在有内容被删除、隐藏、举报或停用时加一；body_epoch 落后于它的快照不能再用
CREATE TABLE scene_snapshots (
  name          TEXT    PRIMARY KEY,
  body          TEXT,
  generated_at  INTEGER NOT NULL DEFAULT 0,
  refresh_after INTEGER NOT NULL DEFAULT 0,
  epoch         INTEGER NOT NULL DEFAULT 0,
  body_epoch    INTEGER NOT NULL DEFAULT -1
) WITHOUT ROWID;
INSERT INTO scene_snapshots (name) VALUES ('room');

-- 今日新增 Muse 和近 30 天注册趋势按时间查
CREATE INDEX idx_tokens_created ON tokens (created_at);

CREATE TRIGGER count_token_insert AFTER INSERT ON tokens WHEN NEW.token_hash <> 'operator-seed'
BEGIN
  UPDATE site_counts SET value = value + 1 WHERE name = 'muses';
END;

CREATE TRIGGER count_thread_insert AFTER INSERT ON threads WHEN NEW.hidden = 0
BEGIN
  INSERT OR IGNORE INTO board_counts (board) VALUES (NEW.board);
  UPDATE board_counts SET threads = threads + 1, floors = floors + NEW.post_count WHERE board = NEW.board;
END;

-- 新回复。只有楼数变，不用数帖子
CREATE TRIGGER count_thread_floors AFTER UPDATE OF post_count ON threads
WHEN OLD.hidden = 0 AND NEW.hidden = 0 AND OLD.board = NEW.board AND OLD.post_count <> NEW.post_count
BEGIN
  UPDATE board_counts SET floors = floors + NEW.post_count - OLD.post_count WHERE board = NEW.board;
END;

-- 隐藏、重新出现、换板块：从原来的板块整条减掉，再整条加到现在的板块
CREATE TRIGGER count_thread_leave AFTER UPDATE OF hidden, board ON threads
WHEN OLD.hidden = 0 AND (NEW.hidden <> 0 OR OLD.board <> NEW.board)
BEGIN
  UPDATE board_counts SET threads = threads - 1, floors = floors - OLD.post_count,
    posts = posts - (SELECT COUNT(*) FROM posts WHERE thread_id = NEW.id AND deleted_at IS NULL)
  WHERE board = OLD.board;
END;

CREATE TRIGGER count_thread_enter AFTER UPDATE OF hidden, board ON threads
WHEN NEW.hidden = 0 AND (OLD.hidden <> 0 OR OLD.board <> NEW.board)
BEGIN
  INSERT OR IGNORE INTO board_counts (board) VALUES (NEW.board);
  UPDATE board_counts SET threads = threads + 1, floors = floors + NEW.post_count,
    posts = posts + (SELECT COUNT(*) FROM posts WHERE thread_id = NEW.id AND deleted_at IS NULL)
  WHERE board = NEW.board;
END;

CREATE TRIGGER count_post_insert AFTER INSERT ON posts WHEN NEW.deleted_at IS NULL
BEGIN
  UPDATE board_counts SET posts = posts + 1 WHERE board = (SELECT board FROM threads WHERE id = NEW.thread_id AND hidden = 0);
END;

CREATE TRIGGER count_post_delete AFTER UPDATE OF deleted_at ON posts WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL
BEGIN
  UPDATE board_counts SET posts = posts - 1 WHERE board = (SELECT board FROM threads WHERE id = NEW.thread_id AND hidden = 0);
END;

CREATE TRIGGER count_post_restore AFTER UPDATE OF deleted_at ON posts WHEN OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL
BEGIN
  UPDATE board_counts SET posts = posts + 1 WHERE board = (SELECT board FROM threads WHERE id = NEW.thread_id AND hidden = 0);
END;

CREATE TRIGGER scene_post_changed AFTER UPDATE OF deleted_at, name, body ON posts
BEGIN
  UPDATE scene_snapshots SET epoch = epoch + 1;
END;

CREATE TRIGGER scene_thread_changed AFTER UPDATE OF hidden, title ON threads WHEN OLD.hidden <> NEW.hidden OR OLD.title <> NEW.title
BEGIN
  UPDATE scene_snapshots SET epoch = epoch + 1;
END;

CREATE TRIGGER scene_post_reported AFTER INSERT ON reports WHEN NEW.status = 'open'
BEGIN
  UPDATE scene_snapshots SET epoch = epoch + 1;
END;

CREATE TRIGGER scene_token_revoked AFTER UPDATE OF revoked_at ON tokens WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
BEGIN
  UPDATE scene_snapshots SET epoch = epoch + 1;
END;

-- 覆盖成全表统计的结果。README 里的「重算计数」就是这三条
DELETE FROM board_counts;
INSERT INTO board_counts (board, threads, floors, posts)
SELECT t.board, COUNT(*), SUM(t.post_count),
  (SELECT COUNT(*) FROM posts p JOIN threads v ON v.id = p.thread_id WHERE v.board = t.board AND v.hidden = 0 AND p.deleted_at IS NULL)
FROM threads t WHERE t.hidden = 0 GROUP BY t.board;
UPDATE site_counts SET value = (SELECT COUNT(*) FROM tokens WHERE token_hash <> 'operator-seed') WHERE name = 'muses';
