import { query, queryOne, transaction } from "../../db/pool.js";
import { notFound, validation } from "../../lib/errors.js";
import { audit } from "../../lib/audit.js";
import { CASTE_CATEGORIES } from "../../lib/constants.js";
import { hashAadhaar, normalizeUdyam, UDYAM_RE } from "../../lib/identity.js";
import {
  buildWorkbook, digitText, looseKey, newImportBatch, importFileName, importRows, normalizeText, parseDate, summarize,
} from "../../lib/spreadsheet.js";
import { getForm } from "../forms/forms.service.js";
import { PHASE_SQL } from "../events/events.service.js";
import { isReserved } from "./registrations.schema.js";
import { categoryLabels, insertApplication, natureLabel, parseBooking } from "./registrations.service.js";

// Bulk import of stall applicants from an Excel / CSV sheet laid out like the
// "Add an applicant" form. Every row is validated by the same booking schema
// (manager mode) and saved like a single manager entry (stall slot or
// waitlist, audit), in its own transaction. On top of the single-entry rules
// an applicant — matched by Aadhaar number or mobile number — may hold only
// one open application per event, and none in two events whose dates overlap;
// earlier rows of the same file count as well. Events on other dates are fine.

export const APPLICANT_COLUMNS = [
  { key: "event_id", header: "Event ID", aliases: ["Event Id", "EventID"] },
  { key: "event_name", header: "Event Name", aliases: ["Event"] },
  { key: "event_date", header: "Event From Date", aliases: ["Event Date", "Event Start Date"] },
  { key: "quota_type", header: "Stall Type", required: true, aliases: ["Stall", "Quota", "Quota Type"] },
  { key: "name", header: "Full Name", required: true, aliases: ["Name", "Applicant Name"] },
  { key: "business_name", header: "Business Name", required: true, aliases: ["Business"] },
  { key: "nature_of_business", header: "Nature of Business", required: true, aliases: ["Business Type", "Nature"] },
  { key: "aadhaar", header: "Aadhaar Number", required: true, aliases: ["Aadhaar", "Aadhar Number", "Aadhar", "Aadhaar No"] },
  { key: "caste_category", header: "Caste Category", required: true, aliases: ["Category", "Caste"] },
  { key: "caste_name", header: "Caste Name", aliases: ["Sub Caste"] },
  { key: "phone", header: "Mobile Number", required: true, aliases: ["Mobile", "Phone", "Mobile No", "Contact Number"] },
  { key: "product_categories", header: "Product Categories", required: true, aliases: ["Product Category", "Products"] },
  { key: "udyam_number", header: "Udyam Registration Number", aliases: ["Udyam Number", "Udyam", "Udyam No"] },
  { key: "email", header: "Email", aliases: ["Email Address", "E-mail"] },
  { key: "dm_notes", header: "Notes", aliases: ["Remarks", "Manager Notes"] },
];
const HEADER = Object.fromEntries(APPLICANT_COLUMNS.map((c) => [c.key, c.header]));
const FIELD_COLUMN = { event_id: "event_id", product_categories: "product_categories" };
const columnOf = (field) => HEADER[FIELD_COLUMN[field] ?? field] ?? (field.startsWith("extra.") ? field.slice(6) : field);

const QUOTA_OF = {
  general: "general", gen: "general", generalstall: "general",
  ews: "ews", reserved: "ews", ewsreserved: "ews", reservedews: "ews", ewsstall: "ews",
  sponsored: "sponsored", sponsor: "sponsored", sponsoredstall: "sponsored",
};
const CASTE_OF = {
  ...Object.fromEntries(CASTE_CATEGORIES.map((c) => [c, c])),
  general: "open", opencategory: "open", ntvj: "vjnt",
};
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const QUOTA_NAMES = "General, EWS / Reserved, Sponsored";
const CASTE_NAMES = "Open, EWS, OBC, SC, ST, VJNT, SBC";

const fmt = (iso) => iso.split("-").reverse().join("-");
const span = (s, e) => (s === e ? fmt(s) : `${fmt(s)} to ${fmt(e)}`);
const eventLabel = (e) => `"${e.title_en || e.title_mr}" (${span(e.start_date, e.end_date)})`;

// Events the user may import into (own district for a manager).
async function eventsFor(scope) {
  const rows = await query(
    `SELECT e.id, e.district_id, e.title_mr, e.title_en, e.start_date, e.end_date, e.status, ${PHASE_SQL} AS phase,
            d.name_en AS district_name_en
       FROM events e JOIN districts d ON d.id = e.district_id
      WHERE e.deleted_at IS NULL AND ($1::int[] IS NULL OR e.district_id = ANY($1))
      ORDER BY e.start_date DESC, e.id DESC`,
    [scope]
  );
  return { rows, byId: new Map(rows.map((e) => [e.id, e])) };
}

async function categoriesAll() {
  return query(
    "SELECT id, name_mr, name_en, slug FROM categories WHERE status = 'published' AND deleted_at IS NULL ORDER BY display_order, id"
  );
}

// The event a row belongs to: its Event ID, else its Event Name (with the
// From Date when several events share the name), else the one chosen in the
// import window. Returns { event } or { error }.
function resolveEvent(values, events, fallback) {
  const id = values.event_id;
  if (id) {
    if (!/^\d+$/.test(id)) return { error: { column: HEADER.event_id, message: "Event ID must be a number" } };
    const e = events.byId.get(Number(id));
    return e ? { event: e } : { error: { column: HEADER.event_id, message: `No event with ID ${id} in the district(s) you manage` } };
  }
  if (values.event_name) {
    const name = normalizeText(values.event_name);
    let matches = events.rows.filter((e) => normalizeText(e.title_mr) === name || normalizeText(e.title_en) === name);
    if (values.event_date) {
      const date = parseDate(values.event_date);
      if (!date) return { error: { column: HEADER.event_date, message: `"${values.event_date}" is not a valid date (use DD-MM-YYYY)` } };
      matches = matches.filter((e) => e.start_date === date);
    }
    if (!matches.length) {
      return { error: { column: HEADER.event_name, message: `No event named "${values.event_name}"${values.event_date ? ` starting on ${values.event_date}` : ""}` } };
    }
    const live = matches.filter((e) => e.status !== "cancelled");
    if (live.length > 1) {
      return { error: { column: HEADER.event_date, message: `${live.length} events are named "${values.event_name}"; add the Event From Date or Event ID` } };
    }
    return { event: live[0] ?? matches[0] };
  }
  if (fallback) return { event: fallback };
  return { error: { column: HEADER.event_id, message: "Event is required: choose an event in the import window or fill Event ID / Event Name" } };
}

// Reads one row into the add-applicant body; returns { body, event, errors }.
function rowToBody(values, ctx) {
  const errors = [];
  const err = (key, message) => errors.push({ column: HEADER[key], message });
  const v = (key) => values[key] ?? "";

  const { event, error } = resolveEvent(values, ctx.events, ctx.fallback);
  if (error) errors.push(error);
  else if (event.status === "cancelled") errors.push({ column: HEADER.event_id, message: `${eventLabel(event)} is cancelled` });

  const quota = QUOTA_OF[looseKey(v("quota_type"))];
  if (!v("quota_type")) err("quota_type", "Stall Type is required");
  else if (!quota) err("quota_type", `Stall Type must be one of: ${QUOTA_NAMES}`);

  const caste = CASTE_OF[looseKey(v("caste_category"))];
  if (!v("caste_category")) err("caste_category", "Caste Category is required");
  else if (!caste) err("caste_category", `Caste Category must be one of: ${CASTE_NAMES}`);

  let nature = "";
  if (!v("nature_of_business")) err("nature_of_business", "Nature of Business is required");
  else {
    const o = ctx.natures.find((x) => [x.value, x.label_en, x.label_mr].some((l) => l && looseKey(l) === looseKey(v("nature_of_business"))));
    if (o) nature = o.value;
    else err("nature_of_business", `"${v("nature_of_business")}" is not an option; use one of: ${ctx.natures.map((x) => x.label_en || x.label_mr).join(", ")}`);
  }

  const categoryIds = [];
  if (!v("product_categories")) err("product_categories", "Product Categories is required");
  else {
    const unknown = [];
    for (const name of v("product_categories").split(/[,;|\n]+/).map((s) => s.trim()).filter(Boolean)) {
      const c = ctx.categories.find((x) => [x.name_en, x.name_mr, x.slug].some((l) => l && looseKey(l) === looseKey(name)));
      if (c) categoryIds.push(c.id);
      else unknown.push(name);
    }
    if (unknown.length) {
      err("product_categories", `Unknown product categor${unknown.length > 1 ? "ies" : "y"}: ${unknown.join(", ")}. Use: ${ctx.categories.map((c) => c.name_en || c.name_mr).join(", ")}`);
    }
  }

  let aadhaar = "";
  if (!v("aadhaar")) err("aadhaar", "Aadhaar Number is required");
  else {
    const a = digitText(v("aadhaar"));
    if (a.error) err("aadhaar", "Aadhaar Number lost digits in Excel (shown like 2.34568E+11); format the column as Text and type the number again");
    else if (!/^\d{12}$/.test(a.value)) err("aadhaar", "Aadhaar Number must be 12 digits");
    else aadhaar = a.value;
  }

  let phone = "";
  if (!v("phone")) err("phone", "Mobile Number is required");
  else {
    const p = digitText(v("phone").replace(/^\+91/, ""));
    if (p.error) err("phone", "Mobile Number lost digits in Excel; format the column as Text and type the number again");
    else phone = p.value.replace(/^(91|0)(?=[6-9]\d{9}$)/, "");
    if (phone && !/^[6-9]\d{9}$/.test(phone)) err("phone", "Enter a valid 10-digit mobile number");
  }

  // Optional, but checked whenever filled in (whether or not the form builder
  // currently stores them).
  if (v("udyam_number") && !UDYAM_RE.test(normalizeUdyam(v("udyam_number")))) {
    err("udyam_number", "Enter a valid Udyam Registration Number (UDYAM-XX-00-0000000)");
  }
  if (v("email") && !EMAIL_RE.test(v("email"))) err("email", "Enter a valid email address");

  const body = {
    event_id: event?.id ?? null,
    quota_type: quota ?? "",
    name: v("name"),
    business_name: v("business_name"),
    nature_of_business: nature,
    product_categories: categoryIds,
    aadhaar,
    caste_category: caste ?? "",
    caste_name: isReserved(caste) ? v("caste_name") : "",
    phone,
    email: v("email"),
    udyam_number: v("udyam_number") ? normalizeUdyam(v("udyam_number")) : "",
    dm_notes: v("dm_notes"),
    language: "en",
  };
  return { body, event, errors };
}

// An open application of the same person (Aadhaar or mobile) for the same
// event, or for another event on overlapping dates; the same event first.
async function existingConflict(db, { aadhaarHash, phone, event }) {
  return db.queryOne(
    `SELECT r.reference_no, r.event_id, r.aadhaar_hash = $1 AS by_aadhaar, (r.phone = $2 AND $2 <> '') AS by_phone,
            e.title_mr, e.title_en, e.start_date, e.end_date
       FROM vendor_registrations r JOIN events e ON e.id = r.event_id
      WHERE r.deleted_at IS NULL AND r.status NOT IN ('rejected', 'cancelled') AND e.deleted_at IS NULL
        AND (r.aadhaar_hash = $1 OR (r.phone = $2 AND $2 <> ''))
        AND (r.event_id = $3 OR (e.status <> 'cancelled' AND e.start_date <= $5 AND e.end_date >= $4))
      ORDER BY (r.event_id = $3) DESC, e.start_date LIMIT 1`,
    [aadhaarHash, phone, event.id, event.start_date, event.end_date]
  );
}

const matchedBy = (aadhaar, phone) => (aadhaar && phone ? "Aadhaar and Mobile Number" : aadhaar ? "Aadhaar Number" : "Mobile Number");

function conflictMessage(c, event) {
  const by = matchedBy(c.by_aadhaar, c.by_phone);
  return c.event_id === event.id
    ? `Already registered for this event (${c.reference_no}, same ${by})`
    : `Already registered in ${eventLabel(c)} on overlapping dates (${c.reference_no}, same ${by})`;
}

// `source` is an uploaded file or a grid sent as JSON (see importRows).
export async function importApplicants(source, user, scope, { eventId = null, dryRun = false } = {}) {
  const events = await eventsFor(scope);
  let fallback = null;
  if (eventId) {
    fallback = events.byId.get(eventId);
    if (!fallback) throw notFound("Event");
    if (fallback.status === "cancelled") throw validation([{ field: "event_id", message: "This event is cancelled" }]);
  }
  const { rows } = importRows(source, APPLICANT_COLUMNS, { sheetName: "Applicants" });
  const form = await getForm("vendor_registration");
  const ctx = {
    events, fallback,
    categories: await categoriesAll(),
    natures: form.fields.find((f) => f.key === "nature_of_business")?.options ?? [],
  };
  const batch = newImportBatch();
  const accepted = []; // { row, event, aadhaarHash, phone }
  const results = [];

  for (const { row, values } of rows) {
    const title = [values.name, values.business_name].filter(Boolean).join(" · ");
    const fail = (errors) => results.push({ row, status: "failed", title, errors });
    const skip = (message) => results.push({ row, status: "skipped", title, message });

    const { body, event, errors } = rowToBody(values, ctx);
    if (!errors.some((e) => e.column === HEADER.event_id || e.column === HEADER.event_name || e.column === HEADER.event_date)) {
      try {
        parseBooking(form, body, { manager: true });
      } catch (err) {
        if (err?.code !== "VALIDATION_ERROR") throw err;
        for (const d of err.details) {
          const column = columnOf(d.field);
          if (!errors.some((e) => e.column === column)) errors.push({ column, message: d.message });
        }
      }
    }
    if (errors.length) {
      fail(errors);
      continue;
    }
    const { data, extra } = parseBooking(form, body, { manager: true });
    const aadhaarHash = hashAadhaar(data.aadhaar);
    // The mobile number identifies the person even if the form builder does
    // not store it.
    const phone = data.phone || body.phone;
    const notStored = [["phone", "Mobile Number"], ["email", "Email"], ["udyam_number", "Udyam Registration Number"]]
      .filter(([k]) => body[k] && !data[k]).map(([, label]) => label);
    const note = notStored.length ? ` · ${notStored.join(", ")} not stored (switched off in the form builder)` : "";

    // Earlier rows of this file.
    const twin = accepted.find((a) => (a.aadhaarHash === aadhaarHash || (phone && a.phone === phone))
      && (a.event.id === event.id || (a.event.start_date <= event.end_date && a.event.end_date >= event.start_date)));
    if (twin) {
      const by = matchedBy(twin.aadhaarHash === aadhaarHash, phone && twin.phone === phone);
      skip(twin.event.id === event.id
        ? `Duplicate of row ${twin.row} in this file (same ${by} for this event)`
        : `Conflicts with row ${twin.row} in this file: already being registered in ${eventLabel(twin.event)} on overlapping dates (same ${by})`);
      continue;
    }
    const existing = await existingConflict({ queryOne }, { aadhaarHash, phone, event });
    if (existing) {
      skip(conflictMessage(existing, event));
      continue;
    }
    if (dryRun) {
      accepted.push({ row, event, aadhaarHash, phone });
      results.push({ row, status: "imported", title, event_id: event.id, message: `Ready to import into ${eventLabel(event)}${note}` });
      continue;
    }

    try {
      const label = await categoryLabels(data.product_categories);
      const outcome = await transaction(async (tx) => {
        // One import at a time per person (Aadhaar and mobile), so parallel
        // uploads cannot both register them; keys locked in a fixed order.
        const keys = [`aadhaar:${aadhaarHash}`, ...(phone ? [`phone:${phone}`] : [])].sort();
        for (const k of keys) await tx.query("SELECT pg_advisory_xact_lock(hashtext('applicant-import'), hashtext($1))", [k]);
        const clash = await existingConflict(tx, { aadhaarHash, phone, event });
        if (clash) return { clash };
        const inserted = await insertApplication(tx, data, extra, {
          label, nature: natureLabel(form, data.nature_of_business), source: "manager", meta: {}, notes: data.dm_notes,
        });
        // Marked as imported in the same transaction: never one without the other.
        await tx.query("UPDATE vendor_registrations SET is_imported = TRUE, import_batch = $1 WHERE id = $2", [batch, inserted.id]);
        await audit(user, "create", "vendor_registrations", inserted.id,
          `Added ${inserted.quota_type} application ${inserted.reference_no} for ${data.name} (bulk import ${batch})`, tx);
        return { inserted };
      });
      if (outcome.clash) {
        skip(conflictMessage(outcome.clash, event));
        continue;
      }
      accepted.push({ row, event, aadhaarHash, phone });
      const { inserted } = outcome;
      results.push({
        row, status: "imported", title, id: inserted.id, event_id: event.id, reference_no: inserted.reference_no,
        message: `${inserted.reference_no} · ${inserted.status === "waitlisted" ? "Waitlisted (no free stall)" : "Pending review"}${note}`,
      });
    } catch (err) {
      if (err?.code === "CONFLICT") {
        skip(`Already registered for this event (same Aadhaar Number)`);
        continue;
      }
      if (err?.code !== "VALIDATION_ERROR") throw err;
      fail(err.details.map((d) => ({ column: columnOf(d.field), message: d.message })));
    }
  }

  const summary = summarize(results, { dryRun, batch });
  if (!dryRun && summary.imported) {
    await audit(user, "import", "vendor_registrations", null,
      `Bulk imported ${summary.imported} applicant(s) from ${importFileName(source)} as ${batch} (${summary.skipped} skipped, ${summary.failed} failed)`);
  }
  return summary;
}

// ── Sample template ─────────────────────────────────────────────────────────

export async function applicantTemplate(scope, eventId) {
  const events = await eventsFor(scope);
  const chosen = eventId ? events.byId.get(eventId) : null;
  if (eventId && !chosen) throw notFound("Event");
  const categories = await categoriesAll();
  const form = await getForm("vendor_registration");
  const natures = form.fields.find((f) => f.key === "nature_of_business")?.options ?? [];
  const nature = (i) => natures[i]?.label_en || natures[i]?.label_mr || "";
  const cat = (i) => categories[i]?.name_en || categories[i]?.name_mr || "";

  const headers = APPLICANT_COLUMNS.map((c) => (c.required ? `${c.header} *` : c.header));
  const example = (o) => APPLICANT_COLUMNS.map((c) => o[c.key] ?? "");
  const ev = chosen ? { event_id: String(chosen.id), event_name: chosen.title_en || chosen.title_mr, event_date: fmt(chosen.start_date) } : {};
  const rows = [
    example({
      ...ev, quota_type: "General", name: "Asha Patil", business_name: "Asha Gruh Udyog", nature_of_business: nature(4) || nature(0),
      aadhaar: "234567890124", caste_category: "Open", phone: "9876543210",
      product_categories: [cat(0), cat(1)].filter(Boolean).join(", "), udyam_number: "UDYAM-MH-26-0012345",
      email: "asha@example.com", dm_notes: "",
    }),
    example({
      ...ev, quota_type: "EWS / Reserved", name: "Ramesh Jadhav", business_name: "Jadhav Handicrafts", nature_of_business: nature(1) || nature(0),
      aadhaar: "345678901238", caste_category: "SC", caste_name: "Mahar", phone: "9123456780",
      product_categories: cat(2) || cat(0), dm_notes: "Verified documents in person",
    }),
  ];
  const textColumns = ["event_date", "aadhaar", "phone"].map((k) => APPLICANT_COLUMNS.findIndex((c) => c.key === k));
  const longest = Math.max(natures.length, categories.length, CASTE_CATEGORIES.length, 3);
  const options = Array.from({ length: longest }, (_, i) => [
    ["General", "EWS / Reserved", "Sponsored"][i] ?? "",
    ["Open", "EWS", "OBC", "SC", "ST", "VJNT", "SBC"][i] ?? "",
    natures[i] ? natures[i].label_en || natures[i].label_mr : "",
    categories[i] ? categories[i].name_en || categories[i].name_mr : "",
  ]);
  const instructions = [
    ["How to fill this sheet"],
    ["1. Fill one applicant per row in the \"Applicants\" sheet, below the headings. Replace the two example rows with your own applicants."],
    ["2. Columns marked * are required. Do not rename or delete the heading row."],
    ["3. Event: choose the event in the import window, or fill Event ID (see the \"Events\" sheet) or Event Name (+ Event From Date when"],
    ["   several events share the name). A row's own Event ID / Event Name is used before the event chosen in the window."],
    ["4. Stall Type, Caste Category, Nature of Business and Product Categories must use the values in the \"Options\" sheet."],
    ["   Several product categories are separated by commas, e.g. \"Processed Food, Handicrafts & Art\"."],
    ["5. Caste Name is required for EWS, OBC, SC, ST, VJNT and SBC. EWS / Reserved stalls are only for those categories."],
    ["6. Aadhaar Number: 12 digits (spaces allowed). Mobile Number: 10-digit Indian mobile number. Format both columns as Text"],
    ["   so Excel does not turn them into 2.34568E+11."],
    ["7. Udyam Registration Number (UDYAM-XX-00-0000000), Email and Notes are optional."],
    ["8. A person (same Aadhaar or Mobile Number) can apply once per event, and not to two events on the same or overlapping"],
    ["   dates. Such rows are skipped and listed in the import summary. Events on different dates are fine."],
    ["9. Applicants take a free stall of their Stall Type, or join its waitlist when none is free, as when added one by one."],
    ["10. Use \"Validate only\" in the import window to check the file before saving anything."],
  ];
  return buildWorkbook([
    { name: "Applicants", headers, rows, textColumns, widths: APPLICANT_COLUMNS.map((c) => Math.max(16, c.header.length + 4)) },
    { name: "Options", headers: ["Stall Type", "Caste Category", "Nature of Business", "Product Categories"], rows: options, widths: [20, 18, 32, 32] },
    {
      name: "Events",
      headers: ["Event ID", "Event Name", "Event From Date", "To Date", "District", "Status"],
      rows: events.rows.filter((e) => e.status !== "cancelled").map((e) => [e.id, e.title_en || e.title_mr, fmt(e.start_date), fmt(e.end_date), e.district_name_en, e.phase]),
      widths: [10, 40, 16, 16, 24, 12],
    },
    { name: "Instructions", headers: instructions[0], rows: instructions.slice(1), widths: [130] },
  ]);
}
