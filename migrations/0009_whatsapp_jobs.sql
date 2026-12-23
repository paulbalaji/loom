-- Stop the old Worker and drain its temporary claims before upgrading.
DROP TABLE whatsapp_inflight;

CREATE TABLE whatsapp_jobs (
  message TEXT PRIMARY KEY NOT NULL,
  account TEXT NOT NULL,
  id TEXT NOT NULL UNIQUE,
  generation TEXT NOT NULL UNIQUE DEFAULT (lower(hex(randomblob(16)))),
  body TEXT NOT NULL,
  expires INTEGER NOT NULL,
  available INTEGER NOT NULL DEFAULT (unixepoch()),
  attempts INTEGER NOT NULL DEFAULT 0,
  staged TEXT,
  owner TEXT
);
CREATE INDEX whatsapp_ready ON whatsapp_jobs(account,available);
CREATE INDEX whatsapp_expiry ON whatsapp_jobs(expires);

CREATE TRIGGER erase_whatsapp_job AFTER INSERT ON pending_erases BEGIN
  DELETE FROM whatsapp_jobs WHERE message=new.target;
END;
CREATE TRIGGER prevent_whatsapp_restore BEFORE INSERT ON whatsapp_jobs
WHEN EXISTS (SELECT 1 FROM pending_erases WHERE target=new.message)
BEGIN
  SELECT raise(ABORT, 'Message pending deletion');
END;
