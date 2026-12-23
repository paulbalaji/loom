-- Temporary work only. The committed turn remains the delivery receipt.
CREATE TABLE whatsapp_inflight (
  message TEXT PRIMARY KEY NOT NULL,
  owner TEXT NOT NULL,
  expires INTEGER NOT NULL
);
CREATE INDEX whatsapp_expiry ON whatsapp_inflight(expires);
