-- The snapshot store is key-agnostic: the hosted server hands it sealed bytes,
-- the desktop hands it plaintext bodies (sealing happens at the relay). The
-- column name claimed sealing that is no longer always there, so it takes the
-- neutral name both adapters can hand it truthfully.
ALTER TABLE snapshots RENAME COLUMN ciphertext TO payload;
