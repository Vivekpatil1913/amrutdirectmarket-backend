-- Where a record came from: the bulk Excel / CSV import, or a single entry
-- (an admin's form, or the public booking form for applicants). Existing
-- rows and every existing insert keep the default (not imported); only the
-- bulk import sets the flag, with the id of its upload (import_batch), so
-- the records of one upload can be found together.
-- Additive only: two columns with safe defaults and two partial indexes.

ALTER TABLE events
  ADD COLUMN IF NOT EXISTS is_imported  BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS import_batch TEXT NOT NULL DEFAULT '';

ALTER TABLE vendor_registrations
  ADD COLUMN IF NOT EXISTS is_imported  BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS import_batch TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS events_imported ON events (import_batch) WHERE is_imported AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS vendor_registrations_imported ON vendor_registrations (import_batch) WHERE is_imported AND deleted_at IS NULL;
