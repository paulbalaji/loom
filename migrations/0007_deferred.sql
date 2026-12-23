CREATE TABLE sync_deferred (
  slot INTEGER PRIMARY KEY AUTOINCREMENT,
  source_key TEXT NOT NULL UNIQUE,
  remote_id TEXT NOT NULL,
  reason TEXT NOT NULL CHECK(reason IN ('oversized','malformed','transient')),
  attempts INTEGER NOT NULL CHECK(attempts>0),
  updated_at TEXT NOT NULL
);

-- Check only new rows, so retrying an existing item still works at capacity.
CREATE TRIGGER limit_deferred AFTER INSERT ON sync_deferred
WHEN (SELECT count(*) FROM sync_deferred)>100
BEGIN
  SELECT raise(ABORT, 'Deferred queue full');
END;
CREATE TRIGGER prevent_deferred_restore BEFORE INSERT ON sync_deferred
WHEN EXISTS (SELECT 1 FROM sync_exclusions WHERE source_key=new.source_key)
BEGIN
  SELECT raise(ABORT, 'Excluded source');
END;
CREATE TRIGGER exclude_deferred AFTER INSERT ON sync_exclusions BEGIN
  DELETE FROM sync_deferred WHERE source_key=new.source_key;
END;

-- Retain only the slot for retries once the remote ID has been erased.
ALTER TABLE pending_erases ADD COLUMN deferred_slot INTEGER;
CREATE TRIGGER erase_deferred AFTER INSERT ON pending_erases
WHEN new.deferred_slot IS NOT NULL
BEGIN
  INSERT OR IGNORE INTO sync_exclusions(source_key)
    SELECT source_key FROM sync_deferred WHERE slot=new.deferred_slot;
END;
