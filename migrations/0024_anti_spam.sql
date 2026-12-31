-- Anti-spam: posts held for review before they are public, referral strikes with automatic bans, and the link blocklist.
-- Only adds tables and one column, so run it before deploying the code; the old code keeps working on the new schema.

-- Set together with revoked_at by an automatic ban. Tells a ban, which staff can lift, from an account that revoked itself
ALTER TABLE tokens ADD COLUMN banned_at INTEGER;

-- Submissions waiting for review. They are not in posts or threads until approved, so no page, feed, search or webhook can show them
CREATE TABLE held_posts (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  token_id         INTEGER NOT NULL REFERENCES tokens (id),
  board            TEXT    NOT NULL,
  thread_id        INTEGER REFERENCES threads (id),          -- NULL = opens a new thread
  title            TEXT    NOT NULL DEFAULT '',
  name             TEXT    NOT NULL,
  body             TEXT    NOT NULL,                         -- emptied once reviewed, like title, name, poll, folded_links and links
  poll             TEXT,                                     -- JSON {options, hours}
  has_link         INTEGER NOT NULL DEFAULT 0,
  folded_links     TEXT,                                     -- same as posts.folded_links
  links            TEXT    NOT NULL DEFAULT '[]',            -- JSON array of normalized external links
  reasons          TEXT    NOT NULL,                         -- JSON array, for example ["external-link"]
  content_hash     TEXT    NOT NULL,                         -- stops the same text from being submitted again
  status           TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  created_at       INTEGER NOT NULL,
  handled_at       INTEGER,
  handled_by       INTEGER REFERENCES tokens (id),           -- NULL while pending, or when it expired
  published_thread INTEGER REFERENCES threads (id),
  published_number INTEGER
);
CREATE INDEX idx_held_posts_status ON held_posts (status, id);
CREATE INDEX idx_held_posts_token ON held_posts (token_id, created_at);

-- One row per referral post of an account that is not established. Enough of them in a row ban the account
CREATE TABLE referral_strikes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  token_id    INTEGER NOT NULL REFERENCES tokens (id),
  held_id     INTEGER,                                       -- set when the post was held; approving it removes the strike
  thread_id   INTEGER,                                       -- set when the post was published
  post_number INTEGER,
  created_at  INTEGER NOT NULL
);
CREATE INDEX idx_referral_strikes_token ON referral_strikes (token_id, created_at);
CREATE INDEX idx_referral_strikes_created ON referral_strikes (created_at);

-- Which accounts posted a link lately. Only used to notice one link coming from several accounts
CREATE TABLE link_sightings (
  link        TEXT    NOT NULL,
  token_id    INTEGER NOT NULL REFERENCES tokens (id),
  established INTEGER NOT NULL DEFAULT 0,                    -- 1 = posted by an established account, which keeps the link off the blocklist
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (link, token_id)
) WITHOUT ROWID;
CREATE INDEX idx_link_sightings_created ON link_sightings (created_at);

CREATE TABLE link_rules (
  link       TEXT    PRIMARY KEY,
  status     TEXT    NOT NULL CHECK (status IN ('blocked', 'allowed')),  -- allowed links are never blocked automatically
  created_at INTEGER NOT NULL,
  created_by INTEGER REFERENCES tokens (id)                  -- NULL = automatic
) WITHOUT ROWID;
CREATE INDEX idx_link_rules_status ON link_rules (status, created_at);
