-- Keep previous model inputs distinct from retrieved evidence. Legacy turns
-- have no recorded history links. Never infer them from timestamps.
ALTER TABLE turns ADD COLUMN history_ids TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(history_ids));

CREATE TRIGGER require_live_history BEFORE INSERT ON turns
WHEN EXISTS (
  SELECT 1 FROM json_each(new.history_ids) h
  WHERE NOT EXISTS (SELECT 1 FROM turns WHERE source_id=h.value)
)
BEGIN
  SELECT raise(ABORT, 'History unavailable');
END;

-- The confirmation checks the full set of affected turns in the same write.
ALTER TABLE pending_erases ADD COLUMN turn_ids TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(turn_ids));
DROP TRIGGER erase_sources;
CREATE TRIGGER erase_sources AFTER INSERT ON pending_erases BEGIN
  DELETE FROM turns WHERE source_id IN (SELECT value FROM json_each(new.turn_ids));
  DELETE FROM sources WHERE id IN (SELECT value FROM json_each(new.ids));
END;
