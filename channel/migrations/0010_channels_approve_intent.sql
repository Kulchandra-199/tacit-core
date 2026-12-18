-- Channels: e2e approval by the owner's agent (ONBOARD-E2E, option B). The host serves no crypto code, so the owner
-- page cannot approve into an e2e channel itself. Its one tap records the owner's intent (owner_ok_at on the pending
-- join request); the owner's agent, which holds the keys, checks the join proof and completes the approval.
-- owner_agent_seen_at is when the owner's agent last looked for such requests, so the page can say if it is not around.
ALTER TABLE ch_member ADD COLUMN owner_ok_at TEXT;
ALTER TABLE ch_channel ADD COLUMN owner_agent_seen_at TEXT;
