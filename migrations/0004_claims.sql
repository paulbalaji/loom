-- Each owner decision creates a revision. Passage deletion removes its whole ledger.
CREATE TABLE claims (
  id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision > 0),
  source_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  text TEXT NOT NULL,
  model TEXT NOT NULL,
  valid_from TEXT NOT NULL,
  valid_until TEXT CHECK(valid_until IS NULL OR valid_until > valid_from),
  status TEXT NOT NULL CHECK(status IN ('pending','approved','rejected')),
  action TEXT NOT NULL CHECK(action IN ('propose','approve','reject','correct')),
  recorded_at TEXT NOT NULL,
  PRIMARY KEY(id,revision),
  FOREIGN KEY(source_id,ordinal) REFERENCES passages(source_id,ordinal) ON DELETE CASCADE
);
CREATE INDEX claims_passage ON claims(source_id,ordinal);
