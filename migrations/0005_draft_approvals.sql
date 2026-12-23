-- Stable turn IDs deduplicate webhooks. Only an individual draft may be approved.
ALTER TABLE replies ADD COLUMN approval_id TEXT;
UPDATE replies SET approval_id=lower(hex(randomblob(32)));
CREATE UNIQUE INDEX reply_approval ON replies(approval_id);
CREATE TRIGGER identify_reply AFTER INSERT ON replies BEGIN
  UPDATE replies SET approval_id=lower(hex(randomblob(32))) WHERE id=new.id;
END;
