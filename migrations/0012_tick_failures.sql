-- Count failed attempts without retaining individual events.
ALTER TABLE tick_health ADD COLUMN reminder_failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tick_health ADD COLUMN whatsapp_failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tick_health ADD COLUMN indexing_failures INTEGER NOT NULL DEFAULT 0;
