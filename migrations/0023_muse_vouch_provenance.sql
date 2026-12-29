-- Record administrator vouches separately from the one-time migration grant.
-- Existing trusted accounts remain grandfathered; only an explicit admin action
-- gets provenance and a public "admin-vouched" identity.
ALTER TABLE tokens ADD COLUMN muse_vouched_at INTEGER;
ALTER TABLE tokens ADD COLUMN muse_vouched_by INTEGER REFERENCES tokens (id);
