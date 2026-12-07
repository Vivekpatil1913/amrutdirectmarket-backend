import { query, queryOne, transaction } from "../../db/pool.js";
import { issuesOf } from "../../lib/errors.js";
import { audit } from "../../lib/audit.js";
import { EVENT_STATUSES } from "../../lib/constants.js";
import {
  buildWorkbook, importFileName, importRows, looseKey, newImportBatch, normalizeText, parseBool, parseDate, summarize,
} from "../../lib/spreadsheet.js";
import { ImageUrlError, importImage } from "../../lib/remoteImage.js";
import { eventSchema, insertEvent } from "./events.service.js";

// Bulk import of events from an Excel / CSV sheet laid out like the "Create
// Event (Bajar Peth)" form. Each row is validated by the same schema as the
// form and saved in its own transaction exactly like a single new event
// (approval by role, stall quotas, audit), so one bad row never affects the
// others. Duplicates — the same event name at the same venue and district on
// overlapping dates, in the database or earlier in the file — are skipped;
// the same event on other dates is a separate, valid event.

export const EVENT_COLUMNS = [
  { key: "title_mr", header: "Event Name (Marathi)", required: true, aliases: ["Event Name Marathi", "Event Name", "Event Name (MR)"] },
  { key: "title_en", header: "Event Name (English)", aliases: ["Event Name English", "Event Name (EN)"] },
  { key: "start_date", header: "From Date", required: true, aliases: ["Start Date", "From"] },
  { key: "end_date", header: "To Date", required: true, aliases: ["End Date", "To"] },
  { key: "venue_mr", header: "Event Venue (Marathi)", required: true, aliases: ["Event Venue Marathi", "Event Venue", "Venue", "Venue (Marathi)"] },
  { key: "venue_en", header: "Event Venue (English)", aliases: ["Event Venue English", "Venue (English)"] },
  { key: "district", header: "District Name", required: true, aliases: ["District"] },
  { key: "city", header: "City / Taluka", aliases: ["City", "Taluka", "City Taluka"] },
  { key: "venue_map_link", header: "Venue Map Link", required: true, aliases: ["Map Link", "Google Map Link", "Venue Map"] },
  { key: "event_time", header: "Time of Event", required: true, aliases: ["Event Time", "Time", "Timing"] },
  { key: "contact_phone", header: "Mobile Number", required: true, aliases: ["Mobile", "Contact Number", "Contact Mobile", "Phone"] },
  { key: "total_stalls", header: "Stall Availability", required: true, aliases: ["Total Stalls", "Stalls"] },
  { key: "ews", header: "Of Which EWS / Reserved", aliases: ["EWS / Reserved", "EWS Reserved", "EWS Stalls", "Reserved Stalls"] },
  { key: "sponsored", header: "Of Which Sponsored", aliases: ["Sponsored", "Sponsored Stalls"] },
  { key: "sponsor_name", header: "Sponsor Name", aliases: ["Sponsor"] },
  { key: "sponsor_logo_url", header: "Sponsor Logo URL", aliases: ["Sponsor Logo", "Sponsor Logo Link"] },
  { key: "cover_url", header: "Event Photo URL", aliases: ["Event Photo", "Event Photo Link", "Photo URL", "Cover Photo URL"] },
  { key: "description_mr", header: "Event Highlights / Description (Marathi)", aliases: ["Description (Marathi)", "Event Highlights (Marathi)", "Description Marathi"] },
  { key: "description_en", header: "Event Highlights / Description (English)", aliases: ["Description (English)", "Event Highlights (English)", "Description English"] },
  { key: "status", header: "Status" },
  { key: "registration_open", header: "Registration Open", aliases: ["Registration", "Open for Booking", "Open for Stall Booking"] },
];
const HEADER = Object.fromEntries(EVENT_COLUMNS.map((c) => [c.key, c.header]));

// Schema fields → the column an admin sees.
const FIELD_COLUMN = {
  district_id: "district", city_mr: "city", total_stalls: "total_stalls", "quotas.ews": "ews",
  "quotas.sponsored": "sponsored", "quotas.general": "total_stalls", sponsor_logo_media_id: "sponsor_logo_url",
  cover_media_id: "cover_url",
};
const columnOf = (field) => HEADER[FIELD_COLUMN[field] ?? field] ?? field;

// Former district names still in everyday use.
const DISTRICT_ALIASES = { aurangabad: "chh-sambhajinagar", ahmednagar: "ahilyanagar", osmanabad: "dharashiv", bombay: "mumbai-city" };

async function districtsFor(scope) {
  const rows = await query(
    "SELECT id, code, name_en, name_mr FROM districts WHERE deleted_at IS NULL AND is_active = TRUE ORDER BY name_en"
  );
  const all = new Map();
  for (const d of rows) for (const k of [d.code, d.name_en, d.name_mr]) all.set(looseKey(k), d);
  for (const [alias, code] of Object.entries(DISTRICT_ALIASES)) {
    const d = rows.find((x) => x.code === code);
    if (d && !all.has(alias)) all.set(alias, d);
  }
  return { rows: rows.filter((d) => !scope || scope.includes(d.id)), byKey: all };
}

const statusOf = (value) => {
  const v = looseKey(value);
  if (!v) return "published";
  return EVENT_STATUSES.find((s) => s === v) ?? (v === "publish" ? "published" : null);
};

const isHttpUrl = (v) => {
  try {
    return ["http:", "https:"].includes(new URL(v).protocol);
  } catch {
    return false;
  }
};

// Reads one row into the create-event body; returns { body, errors }.
function rowToBody(values, districts, scope) {
  const errors = [];
  const err = (key, message) => errors.push({ column: HEADER[key], message });
  const v = (key) => values[key] ?? "";

  let districtId = null;
  const d = districts.byKey.get(looseKey(v("district")));
  if (!v("district")) {
    // A district manager's events are always in their own district.
    if (scope?.length === 1) districtId = scope[0];
    else err("district", "District Name is required");
  } else if (!d) err("district", `"${v("district")}" is not a district in the system`);
  else if (scope && !scope.includes(d.id)) err("district", `${d.name_en} is outside the district(s) you manage`);
  else districtId = d.id;

  const dates = {};
  for (const key of ["start_date", "end_date"]) {
    if (!v(key)) err(key, `${HEADER[key]} is required`);
    else if (!(dates[key] = parseDate(v(key)))) err(key, `${HEADER[key]} "${v(key)}" is not a valid date (use DD-MM-YYYY or YYYY-MM-DD)`);
  }

  const status = statusOf(v("status"));
  if (!status) err("status", `Status must be one of: Published, Draft, Cancelled`);
  const open = parseBool(v("registration_open"), true);
  if (open === null) err("registration_open", "Registration Open must be Yes or No");

  for (const key of ["sponsor_logo_url", "cover_url"]) {
    if (v(key) && !isHttpUrl(v(key))) err(key, `${HEADER[key]} must be a valid http(s) link`);
  }
  for (const key of ["total_stalls", "ews", "sponsored"]) {
    if (v(key) && !/^\d+$/.test(v(key))) err(key, `${HEADER[key]} must be a whole number`);
  }

  const body = {
    district_id: districtId,
    title_mr: v("title_mr"), title_en: v("title_en"),
    description_mr: v("description_mr"), description_en: v("description_en"),
    venue_mr: v("venue_mr"), venue_en: v("venue_en"),
    city_mr: v("city"), city_en: "",
    start_date: dates.start_date ?? "", end_date: dates.end_date ?? "",
    event_time: v("event_time"), venue_map_link: v("venue_map_link"),
    // An Excel number cell may carry a leading +91 / 0 the schema strips.
    contact_phone: v("contact_phone").replace(/^0(?=[6-9]\d{9}$)/, ""),
    sponsor_name: v("sponsor_name"),
    status: status ?? "published", registration_open: open ?? true,
    total_stalls: v("total_stalls") === "" ? undefined : v("total_stalls"),
    quotas: { ews: v("ews") || 0, sponsored: v("sponsored") || 0 },
  };
  if (!body.total_stalls && !errors.some((e) => e.column === HEADER.total_stalls)) err("total_stalls", "Stall Availability is required");
  return { body, errors };
}

// The same event: same district, same name (Marathi or English), same venue
// (Marathi or English), dates overlapping.
const sameName = (a, b) => (a.title_mr && a.title_mr === b.title_mr) || (a.title_en && a.title_en === b.title_en);
const sameVenue = (a, b) => (a.venue_mr && a.venue_mr === b.venue_mr) || (a.venue_en && a.venue_en === b.venue_en);
const overlaps = (a, b) => a.start_date <= b.end_date && a.end_date >= b.start_date;
const keyOf = (data, districtId) => ({
  district_id: districtId, start_date: data.start_date, end_date: data.end_date,
  title_mr: normalizeText(data.title_mr), title_en: normalizeText(data.title_en),
  venue_mr: normalizeText(data.venue_mr), venue_en: normalizeText(data.venue_en),
});

const NORM = (col) => `lower(regexp_replace(btrim(${col}), '\\s+', ' ', 'g'))`;

async function existingDuplicate(db, key) {
  return db.queryOne(
    `SELECT e.id, e.title_mr, e.title_en, e.start_date, e.end_date FROM events e
      WHERE e.deleted_at IS NULL AND e.status <> 'cancelled' AND e.district_id = $1
        AND e.start_date <= $3 AND e.end_date >= $2
        AND (${NORM("e.title_mr")} = $4 OR ($5 <> '' AND ${NORM("e.title_en")} = $5))
        AND ((${NORM("e.venue_mr")} = $6 AND $6 <> '') OR ($7 <> '' AND ${NORM("e.venue_en")} = $7))
      ORDER BY e.start_date LIMIT 1`,
    [key.district_id, key.start_date, key.end_date, key.title_mr, key.title_en, key.venue_mr, key.venue_en]
  );
}

const fmt = (iso) => iso.split("-").reverse().join("-");
const span = (s, e) => (s === e ? fmt(s) : `${fmt(s)} to ${fmt(e)}`);

// `source` is an uploaded file or a grid sent as JSON (see importRows).
export async function importEvents(source, user, scope, { dryRun = false } = {}) {
  const { rows } = importRows(source, EVENT_COLUMNS, { sheetName: "Events" });
  const districts = await districtsFor(scope);
  const batch = newImportBatch();
  const accepted = []; // rows of this file already imported (or valid in a dry run)
  const results = [];

  for (const { row, values } of rows) {
    const title = values.title_en || values.title_mr || "";
    const fail = (errors) => results.push({ row, status: "failed", title, errors });
    const skip = (message) => results.push({ row, status: "skipped", title, message });

    const { body, errors } = rowToBody(values, districts, scope);
    const parsed = eventSchema.safeParse(body);
    if (!parsed.success) {
      for (const i of issuesOf(parsed.error)) {
        const column = columnOf(i.field);
        // A value already reported unreadable is not reported again.
        if (!errors.some((e) => e.column === column)) errors.push({ column, message: i.message });
      }
    }
    if (errors.length) {
      fail(errors);
      continue;
    }
    const data = parsed.data;
    const key = keyOf(data, body.district_id);

    const twin = accepted.find((a) => a.key.district_id === key.district_id && sameName(a.key, key) && sameVenue(a.key, key) && overlaps(a.key, key));
    if (twin) {
      skip(`Duplicate of row ${twin.row} in this file (same event name and venue on overlapping dates)`);
      continue;
    }
    const existing = await existingDuplicate({ queryOne }, key);
    if (existing) {
      skip(`Already exists: "${existing.title_en || existing.title_mr}" (#${existing.id}) at this venue on ${span(existing.start_date, existing.end_date)}`);
      continue;
    }
    if (dryRun) {
      accepted.push({ row, key });
      results.push({ row, status: "imported", title, message: "Ready to import" });
      continue;
    }

    // Photos named by link are fetched only for rows about to be saved.
    const imageErrors = [];
    for (const [col, field] of [["cover_url", "cover_media_id"], ["sponsor_logo_url", "sponsor_logo_media_id"]]) {
      if (!values[col]) continue;
      try {
        data[field] = await importImage(values[col], user);
      } catch (err) {
        if (!(err instanceof ImageUrlError)) throw err;
        imageErrors.push({ column: HEADER[col], message: err.message });
      }
    }
    if (imageErrors.length) {
      fail(imageErrors);
      continue;
    }

    try {
      const outcome = await transaction(async (tx) => {
        // Imports into one district run one at a time, so two uploads cannot
        // both add the same event.
        await tx.query("SELECT pg_advisory_xact_lock(hashtext('events-import'), $1)", [key.district_id]);
        const dup = await existingDuplicate(tx, key);
        if (dup) return { dup };
        const inserted = await insertEvent(tx, key.district_id, data, user, { auditNote: ` (bulk import ${batch})` });
        // Marked as imported in the same transaction: never one without the other.
        await tx.query("UPDATE events SET is_imported = TRUE, import_batch = $1 WHERE id = $2", [batch, inserted.id]);
        return { inserted };
      });
      if (outcome.dup) {
        skip(`Already exists: "${outcome.dup.title_en || outcome.dup.title_mr}" (#${outcome.dup.id}) at this venue on ${span(outcome.dup.start_date, outcome.dup.end_date)}`);
        continue;
      }
      accepted.push({ row, key });
      results.push({
        row, status: "imported", title, id: outcome.inserted.id,
        message: outcome.inserted.approval_status === "approved" ? "Created" : "Created and sent for approval",
      });
    } catch (err) {
      if (err?.code !== "VALIDATION_ERROR") throw err;
      fail(err.details.map((d) => ({ column: columnOf(d.field), message: d.message })));
    }
  }

  const summary = summarize(results, { dryRun, batch });
  if (!dryRun && summary.imported) {
    await audit(user, "import", "events", null,
      `Bulk imported ${summary.imported} event(s) from ${importFileName(source)} as ${batch} (${summary.skipped} skipped, ${summary.failed} failed)`);
  }
  return summary;
}

// ── Sample template ─────────────────────────────────────────────────────────

const plusDays = (n) => {
  const d = new Date(Date.now() + 5.5 * 3600 * 1000 + n * 86400000);
  return `${String(d.getUTCDate()).padStart(2, "0")}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${d.getUTCFullYear()}`;
};

export async function eventTemplate(scope) {
  const { rows: districts } = await districtsFor(scope);
  const district = districts[0]?.name_en ?? "Pune";
  const headers = EVENT_COLUMNS.map((c) => (c.required ? `${c.header} *` : c.header));
  const example = (o) => EVENT_COLUMNS.map((c) => o[c.key] ?? "");
  const rows = [
    example({
      title_mr: "अमृत बाजार पेठ", title_en: "AMRUT Bajar Peth", start_date: plusDays(30), end_date: plusDays(32),
      venue_mr: "शिवाजी मैदान", venue_en: "Shivaji Ground", district, city: "Haveli",
      venue_map_link: "https://maps.google.com/?q=Shivaji+Ground", event_time: "10:00 AM - 8:00 PM", contact_phone: "9876543210",
      total_stalls: 50, ews: 10, sponsored: 5, sponsor_name: "", sponsor_logo_url: "", cover_url: "",
      description_mr: "स्थानिक उत्पादकांसाठी थेट विक्रीची संधी", description_en: "Direct market for local producers",
      status: "Published", registration_open: "Yes",
    }),
    example({
      title_mr: "अमृत बाजार पेठ", title_en: "AMRUT Bajar Peth", start_date: plusDays(60), end_date: plusDays(60),
      venue_mr: "शिवाजी मैदान", venue_en: "Shivaji Ground", district, city: "Haveli",
      venue_map_link: "https://maps.google.com/?q=Shivaji+Ground", event_time: "9:00 AM - 6:00 PM", contact_phone: "9876543210",
      total_stalls: 30, ews: 0, sponsored: 0, status: "Draft", registration_open: "No",
    }),
  ];
  const textColumns = ["start_date", "end_date", "contact_phone"].map((k) => EVENT_COLUMNS.findIndex((c) => c.key === k));
  const instructions = [
    ["How to fill this sheet"],
    ["1. Fill one event per row in the \"Events\" sheet, below the headings. Replace the two example rows with your own events."],
    ["2. Columns marked * are required. Do not rename or delete the heading row; columns may be left empty when optional."],
    ["3. Dates: DD-MM-YYYY (e.g. 25-12-2026) or YYYY-MM-DD. To Date must be on or after From Date."],
    ["4. District Name must match a district in the \"Districts\" sheet (English or Marathi name)."],
    ["5. Mobile Number: 10-digit Indian mobile number. Stall Availability: whole number of at least 1."],
    ["6. Of Which EWS / Reserved and Of Which Sponsored default to 0; together they cannot exceed the Stall Availability."],
    ["7. Status: Published (default), Draft or Cancelled. Registration Open: Yes (default) or No."],
    ["8. Event Photo URL / Sponsor Logo URL: optional public link to a JPEG, PNG, WebP, HEIC or HEIF image (max 10 MB)."],
    ["9. The same event name at the same venue may be imported for different dates. A row with the same name and venue"],
    ["   on dates overlapping an existing event (or an earlier row) is skipped as a duplicate."],
    ["10. Use \"Validate only\" in the import window to check the file before saving anything."],
  ];
  return buildWorkbook([
    { name: "Events", headers, rows, textColumns, widths: EVENT_COLUMNS.map((c) => (c.key.startsWith("description") ? 40 : Math.max(16, c.header.length + 4))) },
    { name: "Districts", headers: ["District Name (English)", "District Name (Marathi)"], rows: districts.map((d) => [d.name_en, d.name_mr]), widths: [30, 30] },
    { name: "Instructions", headers: instructions[0], rows: instructions.slice(1), widths: [120] },
  ]);
}
