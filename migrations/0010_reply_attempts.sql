-- A send interrupted before this upgrade has no known start time.
ALTER TABLE replies ADD COLUMN sending_at INTEGER;
ALTER TABLE replies ADD COLUMN acknowledged_at INTEGER;
