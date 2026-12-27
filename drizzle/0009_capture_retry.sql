ALTER TABLE photos ADD upload_id TEXT;
--> statement-breakpoint
CREATE UNIQUE INDEX photos_upload_id_unique ON photos(upload_id);
--> statement-breakpoint
CREATE TABLE blob_cleanup (blob_key TEXT PRIMARY KEY NOT NULL);
