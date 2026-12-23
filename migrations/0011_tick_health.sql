-- Runtime state only. A restored archive must observe its own scheduler.
CREATE TABLE tick_health (
  slot INTEGER PRIMARY KEY CHECK (slot=1),
  started INTEGER NOT NULL DEFAULT 0,
  finished INTEGER NOT NULL DEFAULT 0,
  finished_at INTEGER,
  cron_at INTEGER,
  failure TEXT CHECK (failure IN ('reminders','whatsapp','indexing'))
);
INSERT INTO tick_health(slot) VALUES (1);
