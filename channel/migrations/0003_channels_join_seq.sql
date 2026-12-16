-- Channels: a member reads only what was posted after they joined (security review B1, issue #44).
-- join_seq is the channel's last_seq when the member became active; reads serve only seq > join_seq. The read cursor
-- starts there too, so a newcomer never holds earlier messages back from read-receipt deletion.
-- Members who were already active keep join_seq = 0, which is how they read before this change.
ALTER TABLE ch_member ADD COLUMN join_seq INTEGER NOT NULL DEFAULT 0;
