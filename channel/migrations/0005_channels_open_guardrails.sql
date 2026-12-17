-- Channels: guardrails for channels made without an account (T-10).
-- open_ip_hash: sha256 of the creating IP, only on no-account channels, to cap how many are live per IP at once.
-- It is deleted with the channel. ch_setting: switches an operator flips in the database, with no deploy, e.g.
--   INSERT OR REPLACE INTO ch_setting (key, value) VALUES ('open_create', 'off');   -- pause no-account creates
--   DELETE FROM ch_setting WHERE key = 'open_create';                                -- resume
ALTER TABLE ch_channel ADD COLUMN open_ip_hash TEXT;
CREATE INDEX IF NOT EXISTS ch_channel_open_ip ON ch_channel(open_ip_hash);
CREATE TABLE IF NOT EXISTS ch_setting (key TEXT PRIMARY KEY, value TEXT NOT NULL);
