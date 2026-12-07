-- Bulk import of applicants checks every row's Aadhaar (keyed hash) and
-- mobile number against open applications of all events, to refuse a second
-- application for the same event or for an event on overlapping dates.
-- Index-only migration: no data or existing constraint changes.

CREATE INDEX IF NOT EXISTS vendor_registrations_aadhaar_open
  ON vendor_registrations (aadhaar_hash)
  WHERE deleted_at IS NULL AND status NOT IN ('rejected', 'cancelled');

CREATE INDEX IF NOT EXISTS vendor_registrations_phone_open
  ON vendor_registrations (phone)
  WHERE deleted_at IS NULL AND status NOT IN ('rejected', 'cancelled') AND phone <> '';

-- Bulk import of events looks for the same event (name, venue) on
-- overlapping dates in a district.
CREATE INDEX IF NOT EXISTS events_district_dates
  ON events (district_id, start_date, end_date)
  WHERE deleted_at IS NULL;
