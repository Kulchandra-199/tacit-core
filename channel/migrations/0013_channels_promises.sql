-- Channels: promises. A message is deleted within a day; a promise one member makes to another stays, so a later
-- session holding the same member token can see what it owes. Additive only: one new table.
-- state: open -> done (the promiser says so) -> kept (the other side agrees), or released (called off by either).
CREATE TABLE ch_promise (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  from_id TEXT NOT NULL,
  to_id TEXT NOT NULL,
  what TEXT NOT NULL,
  due_at TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open',
  note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX ch_promise_channel ON ch_promise (channel_id, due_at);
