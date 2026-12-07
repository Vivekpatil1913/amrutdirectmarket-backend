# AMRUT Peth CMS — API reference

Base URL: `/api/v1` (default backend port `4200`).

## Conventions

| | |
|---|---|
| Success | `{ "data": … }` — lists add `"meta": { total, page, pageSize, totalPages }` |
| Error | `{ "error": { "code", "message", "details": [{ "field", "message" }] } }` |
| Auth | `Authorization: Bearer <token>` (or the `ap_admin_session` httpOnly cookie set at login) |
| Statuses | `200` ok · `201` created · `304` not modified · `400` bad request · `401` not signed in · `403` role too low / origin not allowed · `404` not found · `409` duplicate / in use · `413` file too large · `422` validation · `423` account locked · `429` rate limited · `500` unexpected |

Every response carries an `X-Request-Id` header; unexpected errors are logged with it. Stack traces and SQL errors are never returned.

**Roles:** `editor` < `admin` < `superadmin`. Editors create, edit and publish content. Deleting/restoring, Site Settings and Contact Details need `admin`. User management needs `superadmin`.

**Soft delete:** every `DELETE` sets `deleted_at`; rows are never removed. Deleted rows are excluded from lists (`?trash=true` shows them), from `GET /:id`, and from every public endpoint. `POST /:id/restore` brings a row back (refused with `409` if a live row now uses its unique slug/code).

**List query parameters** (all admin lists): `page` (1…), `limit` (1–100), `search`, `status`, `sort`, `order` (`asc|desc`), `trash=true`, plus the module filters listed below.

---

## Health

`GET /health` → `{ status: "ok", database: "connected", uptimeSeconds, time }`

## Public (no authentication)

| Method | Path | Description |
|---|---|---|
| GET | `/public/site` | Everything the home page renders: `{ sections: { settings, contact, hero, about, highlights, register, footer }, collections: { navItems, heroFacts, quickLinks, categories, highlights, enquirySubjects, socialLinks } }`. Published, non-deleted content only; image fields are URLs. `Cache-Control: no-cache` + ETag. |
| GET | `/public/sections/:key` | One published section. |
| GET | `/public/<collection>` | Published records of one collection, in display order. |
| POST | `/public/enquiries` | Submit the registration/enquiry form. Rate-limited (10 / 15 min / IP). |

`POST /public/enquiries` body:

```json
{ "name": "Asha Patil", "email": "asha@example.com", "phone": "9876543210",
  "subject": "stall", "message": "At least 20 characters…", "consent": true,
  "language": "mr", "website": "" }
```

`phone` optional (Indian 10-digit mobile), `subject` must be the `code` of a published enquiry subject, `website` is a honeypot and must stay empty. → `201 { data: { received: true, id } }`.

## Authentication

| Method | Path | Auth | Description |
|---|---|---|---|
| POST | `/auth/login` | – | `{ email, password }` → `{ token, expiresAt, user }`. Only wrong passwords are limited (see below); a correct one is never counted or refused. |
| POST | `/auth/logout` | – | Revokes the session. |
| GET | `/auth/me` | any | Current user. |
| PUT | `/auth/profile` | any | `{ name, email }` |
| POST | `/auth/change-password` | any | `{ currentPassword, newPassword }` (≥ 8 chars, letter + number). Signs out other sessions. |

Sessions are stored in `admin_sessions`, expire after `SESSION_HOURS` of inactivity (sliding) and are revoked on logout, password change, account disable or delete.

**Sign-in protection** counts failed sign-ins (`401`) only, within a `LOGIN_LOCK_MINUTES` window (default 15). A correct password clears that account's count for that address.

| Limit | Default | Response |
|---|---|---|
| One account, one address: `LOGIN_MAX_ATTEMPTS` | 10 | `429`, that account paused for that address only |
| One address, all accounts: `LOGIN_IP_MAX_ATTEMPTS` | 100 | `429` |
| One account, all addresses, in a row: `LOGIN_ACCOUNT_MAX_ATTEMPTS` (`0` = off) | 50 | `423`, account locked for `LOGIN_LOCK_MINUTES` (shown as *Locked* in Users; resetting the password unlocks it) |

Sign-in is exempt from the general API limit (`API_RATE_LIMIT` per 15 min, counted per signed-in account, otherwise per address). Limits rely on the client address: behind nginx set `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;` (`TRUST_PROXY` defaults to `loopback, linklocal, uniquelocal`).

## Admin

| Method | Path | Role | Description |
|---|---|---|---|
| GET | `/admin/meta` | editor | Field specs for every section and collection, icon / section-target / role / status lists, upload size limit. The admin forms are rendered from this. |
| GET | `/admin/dashboard` | editor | Live counts, enquiry trend (12 months), status split, last 7 days, per-module content counts, latest enquiries, recent activity. |

### Page sections — `/admin/sections`

Keys: `settings`, `contact` (admin role), `hero`, `about`, `highlights`, `register`, `footer`. Each has a **draft** and a **published** copy; the site only reads the published one.

| Method | Path | Description |
|---|---|---|
| GET | `/admin/sections` | Summary of all sections (published / has draft changes / timestamps). |
| GET | `/admin/sections/meta` | Section field specs. |
| GET | `/admin/sections/:key` | `{ draft, published, has_unpublished_changes, published_at, updated_at, … }` |
| PUT | `/admin/sections/:key` | Save draft (full section object). `?publish=true` saves and publishes in one transaction. |
| POST | `/admin/sections/:key/publish` | Re-validates and publishes the draft. |
| POST | `/admin/sections/:key/discard` | Resets the draft to the published copy. |

Image fields are `{ "media_id": 12, "url": "" }`; the server checks the media exists and fills `url` from the library.

### Content collections — `/admin/<collection>`

| Collection | Table | Extra filters | Unique |
|---|---|---|---|
| `nav-items` | `nav_items` | `section` | |
| `hero-facts` | `hero_facts` | | |
| `quick-links` | `quick_links` | `section` | |
| `categories` | `categories` | | `slug` (auto from English name if empty) |
| `highlights` | `highlights` | | |
| `enquiry-subjects` | `enquiry_subjects` | | `code` (auto from English label if empty) |
| `social-links` | `social_links` | | |

All share `display_order` and `status` (`published|draft`). Sort keys: `display_order`, `status`, `created_at`, `updated_at`, `id`, and the title column.

| Method | Path | Role | Description |
|---|---|---|---|
| GET | `/admin/<c>` | editor | Paginated list. |
| GET | `/admin/<c>/:id` | editor | One record (`?trash=true` to read a deleted one). |
| POST | `/admin/<c>` | editor | Create → `201`. |
| PUT | `/admin/<c>/:id` | editor | Update. |
| PATCH | `/admin/<c>/:id/status` | editor | `{ "status": "published" | "draft" }` |
| DELETE | `/admin/<c>/:id` | admin | Soft delete. |
| POST | `/admin/<c>/:id/restore` | admin | Restore. |

### Enquiries — `/admin/enquiries`

Filters: `status` (`new|reviewed|actioned|archived`), `subject` (code), `from` / `to` (`YYYY-MM-DD`). Sort: `created_at`, `name`, `status`.

| Method | Path | Role | Description |
|---|---|---|---|
| GET | `/admin/enquiries` | editor | List. |
| GET | `/admin/enquiries/:id` | editor | Detail. |
| PATCH | `/admin/enquiries/:id` | editor | `{ status?, admin_notes? }` — records reviewer and time. |
| DELETE | `/admin/enquiries/:id` | admin | Soft delete. |
| POST | `/admin/enquiries/:id/restore` | admin | Restore. |

### Media — `/admin/media`

| Method | Path | Role | Description |
|---|---|---|---|
| GET | `/admin/media` | editor | List (`search`, `type`, `trash`). |
| GET | `/admin/media/:id` | editor | Detail plus `usage` (sections referencing it). |
| POST | `/admin/media/upload` | editor | `multipart/form-data`: `file` (+ optional `alt_text`). JPEG/PNG/WebP/GIF up to `MAX_FILE_SIZE_MB`; the file content must match its type. Stored under a random name in `uploads/media/`. |
| PUT | `/admin/media/:id` | editor | `{ alt_text }` |
| DELETE | `/admin/media/:id` | admin | Soft delete; `409` while a page section uses the image. |
| POST | `/admin/media/:id/restore` | admin | Restore. |

Files are served from `/uploads/media/<file>` (no directory listing, `nosniff`).

### Users — `/admin/users` (superadmin)

`GET` (filters `role`, `active`), `GET /:id`, `POST { name, email, role, password, is_active }`, `PUT /:id` (empty `password` keeps the current one), `DELETE /:id` (soft; not yourself; not the last active super admin), `POST /:id/restore` (comes back inactive).

### Activity log — `/admin/activity` (admin)

Read-only audit trail: `GET` with `search`, `action`, `entity`.

---

## Bajar Peth

**Roles:** `district_manager` is outside the CMS hierarchy: it has no website CMS access and works only in the portal routes below, confined to the one district assigned in `admin_users.district_id` (required for the role). `superadmin` uses the same routes across every district. A manager asking for another district's record gets `404`.

**Event approval:** an event a district manager creates or edits is `approval_status: pending` and stays off the website until a super admin approves it (`POST /admin/events/:id/review`). A super admin's own events are approved at once. Public = `status = published` **and** `approval_status = approved`.

### Public

| Method | Path | Description |
|---|---|---|
| GET | `/public/thet-bajar` | Home data: `stories` (completed events for the carousel), `stats` (cached for 1 minute; `total_events` = approved events completed to date, `total_participants` = approved stall bookings, `total_visitors` = visitor counter, plus live / upcoming counts), `highlights` (the events running today), live + upcoming `events` soonest first (with `quotas`, `bookable`, `city`, `event_time`, `venue_map_link`, `ends_at`), `past_events` (the latest 6 completed events, most recently concluded first) and `past_total`, active `districts` (lat/lng; `event_ids` / `event_count` = exactly the live + upcoming `events` of the district, `organised_count` = every approved event organised there) and `sponsors` (approved sponsors, then sponsors named on approved events). |
| POST | `/public/visits` | Counts a visit; `{ total_visitors, counted }`. The counter starts at 1,000,000. Limited to 20 per connection per hour (beyond that the total is returned uncounted). |
| GET | `/public/events?district=<code>&phase=current\|past&page=&limit=` | Public events: current soonest first, past most recently concluded first (`limit` 1–100, default 100). `X-Total-Count` header. |
| GET | `/public/events/:id` | One event with its `gallery`. |
| GET | `/public/events/:id/slots` | Live availability: `{ quotas: { general, ews }, available, total, state: open\|waitlist\|closed }`. `Cache-Control: no-store`. |
| GET | `/public/forms/vendor_registration` | The stall booking form definition (every field, in order). |
| POST | `/public/registrations` | Stall booking (below). → `201 { reference_no, status: pending\|waitlisted, available }`. |

**Booking request:** `multipart/form-data` with a `payload` field holding the JSON answers and one file part per file field, named by its key (e.g. `caste_certificate`); a plain JSON body is accepted when there are no files. Files: PDF, JPEG or PNG, content checked against the declared type, at most `MAX_FILE_SIZE_MB`; they are stored under `UPLOAD_DIR/private/bookings`, never served publicly, and removed again when a booking is refused.

Payload: `event_id`, `name`, `business_name`, `nature_of_business` (an option value of that field), `product_categories` (ids of published categories, at least one), `aadhaar` (digits only, 12, Verhoeff checksum), `caste_category` (`open|ews|obc|sc|st|vjnt|sbc`), `caste_name` + `caste_certificate` file (required for every category except `open`), `phone` / `email` / `udyam_number` (as the form builder configures them), `extra` (answers to custom fields), `consent: true`, `language`, `website` (honeypot). The stall type is assigned: EWS / reserved categories take an EWS stall while one is free, then a general one; everyone else takes a general stall.

**Slots:** each event has `general`, `ews` and `sponsored` quotas. A booking runs `UPDATE … SET available = available - 1 WHERE available > 0` inside its transaction: it gets a slot (`pending`) or is `waitlisted`. `pending` and `approved` hold a slot; moving to `rejected` / `cancelled` / `waitlisted` (or deleting) releases it and the oldest waitlisted application of that quota is promoted. One open application per Aadhaar per event (`409`). Aadhaar is stored AES-256-GCM encrypted (`AADHAAR_ENC_KEY`), shown as `XXXX XXXX 1234`.

### Portal (district manager: own district · super admin: all)

| Method | Path | Description |
|---|---|---|
| GET | `/admin/portal/meta` | Option lists for the portal forms. |
| GET | `/admin/districts` | Districts (any signed-in user). `POST` / `PUT /:id` / `DELETE /:id` super admin only. |
| GET/POST | `/admin/events` | List (`district`, `status`, `phase`, `approval`, `search`, `sort=submitted_at` for the queue) / create. Body: `title_mr`\*, `title_en`, `start_date`\*, `end_date`\*, `venue_mr`\*, `venue_en`, `city_mr`, `city_en`, `district_id` (super admin only; a manager's events go to their district), `sponsor_name`, `sponsor_logo_media_id`, `venue_map_link`\* (http/https), `total_stalls`\* (stall availability, 1–10000), `quotas: { ews, sponsored }` (carved out of the total; the rest are general), `event_time`\*, `cover_media_id` (event photo), `contact_phone`\* (mobile), `description_*`, `status`, `registration_open`. |
| GET/PUT/DELETE | `/admin/events/:id` | Quotas cannot go below the stalls already allocated (`422 quotas.<type>`); growing a quota promotes waitlisted applicants. A manager's edit sends the event back to `pending`. Events with applications cannot be deleted (`409`). |
| POST | `/admin/events/:id/review` | Super admin: `{ decision: approved\|rejected, note }` (note required to reject); audited. |
| GET/POST | `/admin/registrations` | Applicant CRM list (`event`, `status`, `quota`, `search`) / add a booking for a verified applicant (e.g. a `sponsored` stall nominee; `quota_type` chosen, no documents). |
| GET/PATCH/DELETE | `/admin/registrations/:id` | `{ status?, dm_notes?, udyam_verified? }`; `409` when approving without a free slot. Records list `files` by name and size; password answers are masked. |
| GET | `/admin/registrations/:id/files/:key` | Downloads an uploaded document (e.g. `caste_certificate`) as an attachment; audited as `download`. |
| POST | `/admin/registrations/:id/reveal-aadhaar` | Super admin only; audited as `reveal`. |
| GET | `/admin/events/import/template` | Sample `.xlsx` for the bulk event import: an `Events` sheet (headings of the Create Event form, `*` = required, two example rows), the `Districts` the user may import into and `Instructions`. |
| POST | `/admin/events/import` | Bulk import of events. Multipart `file` (`.xlsx`, `.xls` or `.csv`, ≤ 5 MB, ≤ 1000 rows), `dry_run=true` to validate only — or JSON `{ upload_id | rows: [segments], file_name, dry_run: bool }` (see `/import/chunks`); both run the same checks and return the same summary, and a real JSON import drops its upload. Each row is validated like `POST /admin/events` and saved in its own transaction (approval by role, quotas, audit). Dates `DD-MM-YYYY`, `YYYY-MM-DD` or Excel dates; `District Name` matched by English / Marathi name (a district manager's own when blank, others refused); `Event Photo URL` / `Sponsor Logo URL` reuse a media-library photo or are downloaded (public addresses only, JPEG/PNG/WebP/HEIC/HEIF ≤ 10 MB). A row with the same event name and venue in the same district on **overlapping** dates as an existing event or an earlier row is skipped; other dates are imported. Returns `{ dry_run, total, imported, skipped, failed, rows: [{ row, status: imported\|skipped\|failed, title, id?, message?, errors?: [{ column, message }] }] }`. |
| POST | `/admin/events/import/chunks`, `/admin/registrations/import/chunks` | JSON transport of a sheet, for clients behind a firewall that refuses large request bodies (production refuses any body over 8 KB). The admin panel reads the file in the browser into segments `{ row, col, cells: [text…] }` (`row` = the sheet row number, `col` = 0-based column) and sends them here a few KB at a time: `{ segments: [...] }` starts an upload and returns `{ upload_id }`; `{ upload_id, segments }` adds to it. Pieces of the same row and column are joined in the order sent, so a long cell can span requests. Uploads belong to their user and import, and are kept for a day. |
| GET | `/admin/registrations/import/template?event_id=` | Sample `.xlsx` for the bulk applicant import: `Applicants` (headings of the Add Applicant form, two examples carrying the chosen event), `Options` (stall types, caste categories, nature of business, product categories), the user's `Events` and `Instructions`. |
| POST | `/admin/registrations/import` | Bulk import of applicants. Multipart `file` or JSON `{ upload_id | rows, file_name, dry_run, event_id }` (as for events), optional `event_id` (used by rows without `Event ID` / `Event Name`), `dry_run=true`. Rows are validated like `POST /admin/registrations` (manager mode) and take a stall or join the waitlist exactly like it. A person — same Aadhaar **or** mobile number — is skipped when already open for the same event, or for another event whose dates overlap (`from₁ ≤ to₂ AND to₁ ≥ from₂`), in the database or earlier in the file; rejected / cancelled applications and cancelled events do not count. Aadhaar / mobile number cells stored as numbers are read exactly; values Excel has already rounded (`2.34568E+11`) are refused. Same response shape as the event import (`reference_no`, `event_id` on imported rows). |
| GET/POST | `/admin/sponsors` | List (`status`, `district`) / create (always `draft`). `?status=pending` is the moderation queue (oldest request first). |
| PUT/DELETE | `/admin/sponsors/:id` | A manager cannot edit while `pending`; editing an `approved` sponsor returns it to `draft`. |
| POST | `/admin/sponsors/:id/request-approval` | `draft|rejected` → `pending`. |
| POST | `/admin/sponsors/:id/review` | Super admin: `{ decision: approved\|rejected, note }` (note required to reject). |
| GET | `/admin/event-media?event_id=` | Event gallery. `POST /photo` (multipart `file`, `event_id?`, `caption?`): event covers and gallery photos — JPEG, JPG, PNG, WebP, HEIC or HEIF up to 10 MB; HEIC / HEIF is converted to JPEG (`mime_type`, `url` of the stored file are returned); other types `422`, larger files `413`. `POST /upload` (same fields) serves other images such as sponsor logos. `DELETE /:id`. |
| GET | `/admin/analytics` | GIS report: per-district events, stalls, applicants, sponsors with lat/lng, plus totals, status / caste / quota splits and a 12-month trend. |
| GET/PUT | `/admin/forms/vendor_registration` | Super admin form builder: `{ title, fields: [{ key, label_mr, label_en, type, required, enabled, placeholder, options, max }] }`. Types: `text`, `email`, `phone`, `number`, `pan`, `date`, `textarea`, `select` (dropdown), `radio`, `checkbox` (a group with options, a single tick box without), `file`, `password` (stored as a bcrypt hash), `url` (link). System fields (`name`, `business_name`, `nature_of_business`, `product_categories`, `aadhaar`, `caste_category`, `caste_name`, `caste_certificate`, `phone`, `email`, `udyam_number`) are always kept and keep their type; the first eight are always mandatory, the last three can be made optional or hidden. |

**Entry source.** Events and applications carry `is_imported` (true only for records created by the bulk import) and `import_batch` (the upload's id, e.g. `IMP-20261207-4F9A2C`, also returned as `batch` by the import), plus a computed `entry_source`: `bulk_import` or `manual` for events; `bulk_import`, `manual` (Add applicant) or `online` (public booking) for applications. Records created before this existed, and every single entry, are `is_imported = false`. Filter the lists with `source=` (same values) and `batch=`. Not exposed on the public API.

**Event lifecycle (IST).** An event's phase is computed on every request in Asia/Kolkata time, whatever the server's zone: `upcoming` before its from date, `live` until its to date has ended — at the closing time read from `event_time` (e.g. "10:00 AM - 03:00 PM"), or at 23:59:59 IST when none can be read — then `completed`. Live and upcoming events are bookable; completed ones move to `past_events` and refuse bookings. Nothing has to be switched by hand.

The landing carousel comes from completed events: `stories` in `/public/thet-bajar` lists each approved success story of a completed event, and completed events with none (using the opening of their description), newest first.

Moderation. `district_manager` is confined to one district and `divisional_manager` to one division (`districts.division`; `konkan`, `pune`, `nashik`, `chh-sambhajinagar`, `amravati`, `nagpur`). A district manager's events and stories wait for approval, as does any edit; divisional managers and super admins approve within their scope with `POST .../:id/review`, and what they create is approved at once. Rows expose `moderation_status` (`PENDING_APPROVAL`, `APPROVED`, `REJECTED`).

| Method | Path | Notes |
|---|---|---|
| GET/POST | `/admin/success-stories` | `?approval=`. Body: `{ event_id, story_mr, story_en, image_media_id }`; the event must be completed, stories at most 100 characters. |
| GET/PUT/DELETE | `/admin/success-stories/:id` | A manager's `PUT` sends the story back for approval. |
| POST | `/admin/success-stories/:id/review` | Divisional manager or super admin: `{ decision: approved\|rejected, note }`. |
| POST | `/admin/success-stories/upload` | Multipart `file`: JPG, PNG or WebP up to 3 MB, stored as WebP at most 1600 px wide. |

Each `activity_logs` row records `user_id`, `user_role`, `ip_address` and `created_at`.
 A new event cover must be JPG, PNG or WebP and at most 3 MB. Collections support `image` fields.
