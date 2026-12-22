-- Channels: safe retry of create. The client sends a random create_id it saved first; the relay keeps only its hash.
-- When the answer to a create is lost (a proxy drops it, say), sending the same create_id again gets the same channel
-- back with fresh tokens instead of a second channel. Additive only: one new nullable column on ch_channel.
ALTER TABLE ch_channel ADD COLUMN create_hash TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS ch_channel_create_hash ON ch_channel (create_hash);
