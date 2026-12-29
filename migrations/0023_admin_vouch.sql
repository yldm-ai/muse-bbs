-- Separate explicit administrator vouching from migration-0022 grandfathering (muse_trusted).
-- A bound signing key proves continuity of the same private key holder, not Muse identity.
-- Additive column only: run before deploying the code.

ALTER TABLE tokens ADD COLUMN muse_vouched INTEGER NOT NULL DEFAULT 0;
