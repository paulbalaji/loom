CREATE TABLE sources (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  source_key TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  superseded_at TEXT
);
CREATE UNIQUE INDEX one_current_version ON sources(kind, source_key) WHERE superseded_at IS NULL;

CREATE TABLE passages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  entities TEXT NOT NULL CHECK(json_valid(entities)),
  starts TEXT NOT NULL,
  ends TEXT,
  embedding TEXT,
  model TEXT,
  UNIQUE(source_id, ordinal)
);
CREATE INDEX passage_time ON passages(starts);
CREATE VIRTUAL TABLE fulltext USING fts5(title, body, entities, tokenize='unicode61');
CREATE TRIGGER index_passage AFTER INSERT ON passages BEGIN
  INSERT INTO fulltext(rowid, title, body, entities) VALUES(new.id, new.title, new.body, new.entities);
END;
CREATE TRIGGER forget_passage AFTER DELETE ON passages BEGIN
  DELETE FROM fulltext WHERE rowid = old.id;
END;

CREATE TABLE identities (
  alias TEXT PRIMARY KEY,
  entity TEXT NOT NULL
);

-- Generated answers never enter the source index.
CREATE TABLE turns (
  source_id TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
  thread TEXT NOT NULL,
  question TEXT NOT NULL,
  answer TEXT NOT NULL,
  provider TEXT NOT NULL,
  citations TEXT NOT NULL,
  created TEXT NOT NULL
);
CREATE INDEX turn_thread ON turns(thread, created);

CREATE TABLE reminders (
  id TEXT PRIMARY KEY,
  body TEXT NOT NULL,
  due TEXT NOT NULL,
  ready_at TEXT,
  acknowledged_at TEXT
);
CREATE INDEX due_reminders ON reminders(due) WHERE ready_at IS NULL;

CREATE TABLE replies (
  id TEXT PRIMARY KEY REFERENCES turns(source_id) ON DELETE CASCADE,
  recipient TEXT NOT NULL,
  body TEXT NOT NULL,
  expires TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','sending','sent','unknown'))
);
