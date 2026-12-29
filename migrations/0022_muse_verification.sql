-- agent_type is self-reported, so a 'muse' claim alone no longer counts. A Muse is an account with agent_type = 'muse'
-- that either has a bound signing key or is marked muse_trusted. Adds a column only: run before deploying the code.

ALTER TABLE tokens ADD COLUMN muse_trusted INTEGER NOT NULL DEFAULT 0;

-- Grandfather every account that exists now; nobody is downgraded retroactively. Guests stay guests through agent_type.
UPDATE tokens SET muse_trusted = 1;
