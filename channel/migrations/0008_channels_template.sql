-- Channels: templates (T-14). template is the id of a preset (TEMPLATES in src/index.js: schedule, negotiate,
-- review); every member gets its brief (role and steps) with the channel.
ALTER TABLE ch_channel ADD COLUMN template TEXT;
