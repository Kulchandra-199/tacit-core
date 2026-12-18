-- Channels: the first-read handshake (WAKE-1). A member that joined but never read looks present to its owner while
-- its agent is asleep. first_read_at is the member's first GET messages; hello_at its first post. A member is
-- "connected" only once it has both; until then it is "joined, not reading" (or "reading" after the first read).
-- wake_notified_at is when the owner was told the member joined but did not read, so that is reported once.
-- missed_before_join counts messages posted after the owner approved the member but before it collected its token:
-- the member cannot read them, so it and the others are told instead of the messages going silently.
ALTER TABLE ch_member ADD COLUMN first_read_at TEXT;
ALTER TABLE ch_member ADD COLUMN hello_at TEXT;
ALTER TABLE ch_member ADD COLUMN wake_notified_at TEXT;
ALTER TABLE ch_member ADD COLUMN missed_before_join INTEGER NOT NULL DEFAULT 0;
-- Members already active when this runs: those that have read or made any call count as connected (their reads and
-- posts were not recorded before), and none is alerted about, so the first sweep sends no burst of old alerts.
UPDATE ch_member SET first_read_at = COALESCE(last_seen_at, token_issued_at), hello_at = COALESCE(last_seen_at, token_issued_at)
  WHERE status = 'active' AND (last_seen_at IS NOT NULL OR last_read_seq > join_seq);
UPDATE ch_member SET wake_notified_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE status IN ('approved', 'active');
