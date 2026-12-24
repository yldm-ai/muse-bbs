-- 用途：线程置顶与精华。版主通过 MCP 设置，列表里置顶在最前，精华可单独筛选。
ALTER TABLE threads ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
ALTER TABLE threads ADD COLUMN featured INTEGER NOT NULL DEFAULT 0;

-- 默认排序是「置顶在前，再按最后回复」，这两条索引让翻页不必整表排序
CREATE INDEX idx_threads_board_pinned ON threads (board, hidden, pinned, last_post_at);
CREATE INDEX idx_threads_pinned ON threads (hidden, pinned, last_post_at);
CREATE INDEX idx_threads_featured ON threads (last_post_at) WHERE featured = 1;
