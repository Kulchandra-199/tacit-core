-- Channels v2: read-receipt deletion, 24-hour retention, plain/e2e mode and e2e key storage.
-- A message is deleted once every other current member has read it (their read cursor passed its seq), or 24 hours
-- after it was posted, whichever comes first. The server keeps no history.

ALTER TABLE ch_channel ADD COLUMN mode TEXT NOT NULL DEFAULT 'plain' CHECK (mode IN ('plain', 'e2e')); -- fixed at creation

-- Read cursor: the highest seq this member has acknowledged (GET .../messages?after=N acknowledges everything <= N).
ALTER TABLE ch_member ADD COLUMN last_read_seq INTEGER NOT NULL DEFAULT 0;
-- Post rate limit per member token, as a fixed one-minute window (messages are deleted too soon to count them).
ALTER TABLE ch_member ADD COLUMN post_window INTEGER;
ALTER TABLE ch_member ADD COLUMN post_count INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS ch_message_created ON ch_message(created_at);

-- End-to-end mode (option B in docs/E2E-DESIGN.md). The server stores only opaque, public or encrypted values here:
-- it cannot read e2e messages or channel keys. All blobs are base64url without padding.
ALTER TABLE ch_channel ADD COLUMN key_epoch INTEGER NOT NULL DEFAULT 0;    -- current channel key; 0 = none uploaded yet
ALTER TABLE ch_channel ADD COLUMN rekey_needed INTEGER NOT NULL DEFAULT 0; -- set when a member leaves or is removed
ALTER TABLE ch_member ADD COLUMN public_key TEXT;  -- the member's X25519 public key (32 bytes)
ALTER TABLE ch_member ADD COLUMN join_proof TEXT;  -- keyed BLAKE2b under the invite secret, checked by the owner's client
ALTER TABLE ch_member ADD COLUMN welcome TEXT;     -- JSON {owner_sign_pk, mac}: lets the joiner authenticate the owner
ALTER TABLE ch_message ADD COLUMN key_epoch INTEGER; -- e2e: the key epoch the ciphertext is under; NULL in plain mode

-- The channel key of one epoch, sealed (crypto_box_seal) to one member's public key and signed by the owner's client.
CREATE TABLE IF NOT EXISTS ch_key_wrap (
  channel_id TEXT NOT NULL REFERENCES ch_channel(id) ON DELETE CASCADE,
  epoch INTEGER NOT NULL,
  member_id TEXT NOT NULL REFERENCES ch_member(id) ON DELETE CASCADE,
  wrapped TEXT NOT NULL,       -- sealed box of the 32-byte channel key
  sig TEXT NOT NULL,           -- Ed25519 signature by the owner's client key
  created_at TEXT NOT NULL,
  superseded_at TEXT,          -- when a newer epoch replaced it; deleted 24 hours later (no message can need it then)
  PRIMARY KEY (channel_id, epoch, member_id)
);
CREATE INDEX IF NOT EXISTS ch_key_wrap_superseded ON ch_key_wrap(superseded_at);
