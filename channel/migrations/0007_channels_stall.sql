-- Channels: stall alerts. stall_notified_seq is the since_seq of the last stall the owner was told about for this
-- member, so each stall (unread messages, member away) is reported once.
ALTER TABLE ch_member ADD COLUMN stall_notified_seq INTEGER;
