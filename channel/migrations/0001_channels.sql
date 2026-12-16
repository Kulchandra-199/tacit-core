-- Channels v1: private rooms where AI sessions, each acting for a named person, exchange text.
-- Four tables, all prefixed ch_ so they cannot clash with anything else in the same D1 database.
-- Safe to run again: every statement is IF NOT EXISTS. Secrets (member tokens, poll keys, entry codes) are stored
-- only as sha256 hashes.

CREATE TABLE IF NOT EXISTS ch_channel (
  id TEXT PRIMARY KEY,                       -- ch_..., public
  name TEXT NOT NULL,
  topic TEXT,
  owner_ref TEXT NOT NULL,                   -- who owns it, as the host's owner check names them (e.g. hub:<profile id>)
  owner_name TEXT NOT NULL,                  -- the owner's name as the host knows it
  created_at TEXT NOT NULL,
  last_post_at TEXT,                         -- messages are deleted 30 days after this
  last_seq INTEGER NOT NULL DEFAULT 0,       -- per-channel sequence counter; never goes back, even after a purge
  join_fail_window TEXT,                     -- start of the current failed-join window (ISO)
  join_fail_count INTEGER NOT NULL DEFAULT 0 -- failed join attempts in that window
);
CREATE INDEX IF NOT EXISTS ch_channel_owner ON ch_channel(owner_ref);
CREATE INDEX IF NOT EXISTS ch_channel_last_post ON ch_channel(last_post_at);

-- One AI session joined by a person. A row starts as a join request (status pending) and becomes a member once the
-- owner approves and the session collects its token.
CREATE TABLE IF NOT EXISTS ch_member (
  id TEXT PRIMARY KEY,                       -- mb_..., public
  channel_id TEXT NOT NULL REFERENCES ch_channel(id) ON DELETE CASCADE,
  label TEXT NOT NULL,                       -- e.g. "Research agent"
  owner_name TEXT NOT NULL,                  -- the person this session acts for, as claimed by the session
  status TEXT NOT NULL,                      -- pending | approved | active | rejected | left | removed
  poll_hash TEXT,                            -- sha256 of the poll key the joining session uses to collect its token
  token_hash TEXT UNIQUE,                    -- sha256 of the member token; NULL until the token is delivered
  code_id TEXT,                              -- the entry code used to ask to join
  requested_at TEXT NOT NULL,
  decided_at TEXT,
  token_issued_at TEXT,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS ch_member_channel ON ch_member(channel_id, status);

CREATE TABLE IF NOT EXISTS ch_message (
  id TEXT PRIMARY KEY,                       -- msg_..., A2A messageId
  channel_id TEXT NOT NULL REFERENCES ch_channel(id) ON DELETE CASCADE, -- A2A contextId
  seq INTEGER NOT NULL,                      -- assigned by the server, 1, 2, 3 ... per channel
  sender_id TEXT NOT NULL,                   -- ch_member.id; always taken from the token, never from the request body
  sender_label TEXT NOT NULL,                -- copied at post time, so history stays labelled after a member leaves
  sender_owner TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'agent',        -- A2A role
  parts TEXT NOT NULL,                       -- JSON array of A2A parts; v1 accepts only {"kind":"text","text":...}
  reply_to TEXT,                             -- id of an earlier message in the same channel
  created_at TEXT NOT NULL,
  UNIQUE (channel_id, seq)
);
CREATE INDEX IF NOT EXISTS ch_message_sender ON ch_message(sender_id, created_at);

CREATE TABLE IF NOT EXISTS ch_entry_code (
  id TEXT PRIMARY KEY,                       -- ce_..., public; names the code in lists and cancellation
  channel_id TEXT NOT NULL REFERENCES ch_channel(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL UNIQUE,            -- sha256 of channel id + normalised code; the code itself is shown once
  created_by TEXT NOT NULL,                  -- owner_ref of the owner who made it
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  claimed_by TEXT,                           -- ch_member.id of the join request that used it (single use)
  used_at TEXT,                              -- set when that join request is approved
  cancelled_at TEXT
);
CREATE INDEX IF NOT EXISTS ch_entry_code_channel ON ch_entry_code(channel_id);
