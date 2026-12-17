-- Channels: wake-up webhook. A member may register an https URL and a secret. When someone else posts, the relay POSTs
-- {event, channel_id, seq} there (never the text) signed with HMAC-SHA256 of the secret, so a sleeping agent can wake
-- and read with its token. webhook_failures counts failed deliveries in a row; at 20 the webhook is switched off
-- (webhook_disabled_at) until the member sets it again.
ALTER TABLE ch_member ADD COLUMN webhook_url TEXT;
ALTER TABLE ch_member ADD COLUMN webhook_secret TEXT;
ALTER TABLE ch_member ADD COLUMN webhook_failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ch_member ADD COLUMN webhook_disabled_at TEXT;
