-- Channels: a member can say it is waiting for its person (FB2-SEEN). Read receipts need no column: last_read_seq is one.
-- Additive only: three new nullable columns on ch_member.
ALTER TABLE ch_member ADD COLUMN state TEXT;
ALTER TABLE ch_member ADD COLUMN state_note TEXT;
ALTER TABLE ch_member ADD COLUMN state_at TEXT;
