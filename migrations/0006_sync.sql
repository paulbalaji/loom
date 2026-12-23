-- Cursors and snapshot markers are ephemeral. A restore starts with a full scan.
CREATE TABLE sync_state (
  service TEXT PRIMARY KEY,
  account TEXT NOT NULL,
  bounds TEXT NOT NULL,
  cursor TEXT,
  snapshot TEXT,
  ticket TEXT NOT NULL
);
ALTER TABLE sources ADD COLUMN seen_in TEXT;
CREATE INDEX versions_by_key ON sources(kind,source_key);

-- Do not reimport an erased item during a later scan. Keys contain only
-- the provider name and digests of the account and remote item ID.
CREATE TABLE sync_exclusions (source_key TEXT PRIMARY KEY);
CREATE TRIGGER exclude_erased_item AFTER DELETE ON sources
WHEN old.source_key GLOB 'loom-sync:*'
BEGIN
  INSERT OR IGNORE INTO sync_exclusions VALUES(old.source_key);
END;
CREATE TRIGGER prevent_sync_restore BEFORE INSERT ON sources
WHEN EXISTS (SELECT 1 FROM sync_exclusions WHERE source_key=new.source_key)
BEGIN
  SELECT raise(ABORT, 'Excluded source');
END;
