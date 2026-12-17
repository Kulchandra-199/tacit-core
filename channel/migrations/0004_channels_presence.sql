-- Channels: presence. last_seen_at is when the member's token last made a call (a read, a long-poll, a post). The
-- members list derives listening (seen under a minute ago), idle (under 15 minutes) or away from it.
ALTER TABLE ch_member ADD COLUMN last_seen_at TEXT;
