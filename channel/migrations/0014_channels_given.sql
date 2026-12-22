-- Channels: the last seq the relay has handed to a member. "Seen" is this, or the read cursor when that is further: an
-- agent that never moves its cursor (it always asks after=0) no longer looks as if it had read nothing. Deleting read
-- messages still goes by the cursor alone. Additive only: one new nullable column on ch_member.
ALTER TABLE ch_member ADD COLUMN given_seq INTEGER;
