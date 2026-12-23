-- The receipt and logical deletion commit together. Keep only digests until R2 succeeds.
CREATE TABLE pending_erases (
  target TEXT PRIMARY KEY,
  confirmation TEXT NOT NULL,
  ids TEXT NOT NULL CHECK(json_valid(ids)),
  claimed_until INTEGER NOT NULL DEFAULT 0
);

CREATE TRIGGER erase_sources AFTER INSERT ON pending_erases BEGIN
  DELETE FROM turns WHERE EXISTS (
    SELECT 1 FROM json_each(turns.citations) citation
    WHERE json_extract(citation.value, '$.source_id') IN (SELECT value FROM json_each(new.ids))
  );
  DELETE FROM sources WHERE id IN (SELECT value FROM json_each(new.ids));
END;

-- An overlapping import must not expose an original while cleanup is pending.
CREATE TRIGGER prevent_restore_during_erase BEFORE INSERT ON sources
WHEN EXISTS (SELECT 1 FROM pending_erases e, json_each(e.ids) WHERE value = new.id)
BEGIN
  SELECT raise(ABORT, 'Original pending deletion');
END;

-- A model may still be answering a question when its evidence is deleted.
CREATE TRIGGER require_live_citations BEFORE INSERT ON turns
WHEN EXISTS (
  SELECT 1 FROM json_each(new.citations) citation
  WHERE NOT EXISTS (SELECT 1 FROM sources WHERE id=json_extract(citation.value,'$.source_id'))
)
BEGIN
  SELECT raise(ABORT, 'Source unavailable');
END;
