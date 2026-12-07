-- Bulk import rows sent by the admin panel as JSON in small pieces (the
-- site's firewall refuses request bodies over 8 KB, so a sheet cannot be
-- sent in one request). Each piece is kept until the import that reads it,
-- for at most a day; nothing here is ever shown or exported.
CREATE TABLE IF NOT EXISTS import_upload_parts (
  id          BIGSERIAL PRIMARY KEY,
  upload_id   TEXT NOT NULL,
  kind        TEXT NOT NULL,
  user_id     INTEGER NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  segments    JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS import_upload_parts_upload ON import_upload_parts (upload_id, id);
CREATE INDEX IF NOT EXISTS import_upload_parts_created ON import_upload_parts (created_at);
