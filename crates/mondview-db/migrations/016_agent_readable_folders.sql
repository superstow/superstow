-- Which folders a paired agent may read. Nothing, until the user says so.
--
-- Until now a paired agent could read every note in the vault: the MCP surface
-- reported read access unconditionally and there was no flag by which any note
-- could be withheld. That was survivable while agents ran on loopback beside
-- the vault. It stops being survivable once agents are always-on and the
-- vault's ciphertext has to live somewhere they can reach, because the choice
-- becomes "share everything or have no agents".
--
-- Nullable on purpose, and this is the difference from auto_accept.
--
--   NULL  no opinion at this level; keep looking up the tree
--   0     explicitly withheld, even inside a shared parent
--   1     shared, and inherited by everything beneath
--
-- Trust needs only one direction, because there is no such thing as an
-- explicitly-untrusted folder: a row is either present and trusted or absent.
-- Sharing needs both, because the point is holding one child back from a shared
-- area without unsharing the parent. A two-state column could not express that.
--
-- Resolution is nearest-ancestor-wins: among the rows that are an ancestor of
-- (or equal to) a note's path and hold an opinion, the one with the longest
-- path decides. No opinion anywhere above it means unshared.
--
-- No backfill. Every existing row gets NULL and every existing vault therefore
-- starts fully private, which is both the correct default and the correct
-- behaviour on upgrade.
ALTER TABLE folder_settings
    ADD COLUMN agent_readable INTEGER
    CHECK (agent_readable IS NULL OR agent_readable IN (0, 1));
