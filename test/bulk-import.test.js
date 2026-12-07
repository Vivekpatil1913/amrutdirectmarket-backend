// End-to-end tests of the bulk Excel / CSV import of events and applicants,
// against their own throwaway database.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "fs";
import os from "os";
import path from "path";
import pg from "pg";
import * as XLSX from "xlsx";
import { loadEnvFile } from "../src/config/loadEnv.js";

loadEnvFile();
const TEST_DB = "amrit_peth_cms_bulk_test";
process.env.NODE_ENV = "test";
process.env.PGDATABASE = TEST_DB;
process.env.LOG_REQUESTS = "false";
process.env.SEED_ADMIN_EMAIL = "admin@test.local";
process.env.SEED_ADMIN_PASSWORD = "Admin@12345";
process.env.UPLOAD_DIR = mkdtempSync(path.join(os.tmpdir(), "ap-bulk-uploads-"));

let server, base, pool, verhoeffValid;
let admin, pune; // tokens
let districts, categories;

async function call(method, url, { body, auth = admin, form } = {}) {
  const headers = {};
  if (auth) headers.Authorization = `Bearer ${auth}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(base + url, { method, headers, body: form ?? (body === undefined ? undefined : JSON.stringify(body)) });
  const type = res.headers.get("content-type") ?? "";
  const json = type.includes("json") ? await res.json().catch(() => ({})) : {};
  return { status: res.status, body: json, res };
}

const IST_MS = 330 * 60000;
const inDays = (n) => new Date(Date.now() + IST_MS + n * 86400000).toISOString().slice(0, 10);
const ddmmyyyy = (iso) => iso.split("-").reverse().join("-");

let seq = 0;
function aadhaar() {
  seq += 1;
  const eleven = `3${String(1000000000 + seq).slice(-10)}`;
  for (let d = 0; d <= 9; d += 1) if (verhoeffValid(`${eleven}${d}`)) return `${eleven}${d}`;
  throw new Error("unreachable");
}
let phoneSeq = 0;
const phone = () => `97${String(10000000 + (phoneSeq += 1)).slice(-8)}`;

// An .xlsx (or .csv) file of the given rows (arrays), headings first.
function workbook(sheetName, headers, rows, { csv = false, mutate } = {}) {
  const ws = XLSX.utils.aoa_to_sheet([headers, ...rows]);
  mutate?.(ws);
  if (csv) return Buffer.from(`﻿${XLSX.utils.sheet_to_csv(ws)}`, "utf8");
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, sheetName);
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
}

async function upload(url, buffer, { name = "import.xlsx", auth = admin, fields = {} } = {}) {
  const form = new FormData();
  form.append("file", new Blob([buffer]), name);
  for (const [k, v] of Object.entries(fields)) form.append(k, String(v));
  return call("POST", url, { auth, form });
}

const byRow = (summary) => Object.fromEntries(summary.rows.map((r) => [r.row, r]));
const columns = (r) => (r.errors ?? []).map((e) => e.column).sort();

// ── Events ──────────────────────────────────────────────────────────────────

const EVENT_HEADERS = [
  "Event Name (Marathi) *", "Event Name (English)", "From Date *", "To Date *", "Event Venue (Marathi) *", "Event Venue (English)",
  "District Name *", "City / Taluka", "Venue Map Link *", "Time of Event *", "Mobile Number *", "Stall Availability *",
  "Of Which EWS / Reserved", "Of Which Sponsored", "Sponsor Name", "Sponsor Logo URL", "Event Photo URL",
  "Event Highlights / Description (Marathi)", "Event Highlights / Description (English)", "Status", "Registration Open",
];
const eventRow = (o = {}) => {
  const v = {
    title_mr: "सातारा बाजार पेठ", title_en: "Satara Bajar Peth", from: ddmmyyyy(inDays(10)), to: ddmmyyyy(inDays(12)),
    venue_mr: "गांधी मैदान", venue_en: "Gandhi Ground", district: "Satara", city: "Satara",
    map: "https://maps.google.com/?q=Gandhi+Ground", time: "10:00 AM - 8:00 PM", mobile: "9822012345", stalls: "20",
    ews: "", sponsored: "", sponsor: "", logo: "", photo: "", desc_mr: "", desc_en: "", status: "", open: "",
    ...o,
  };
  return [v.title_mr, v.title_en, v.from, v.to, v.venue_mr, v.venue_en, v.district, v.city, v.map, v.time, v.mobile, v.stalls,
    v.ews, v.sponsored, v.sponsor, v.logo, v.photo, v.desc_mr, v.desc_en, v.status, v.open];
};
const importEvents = (rows, opts = {}) => upload("/admin/events/import", workbook("Events", EVENT_HEADERS, rows, opts), opts);

// ── Applicants ──────────────────────────────────────────────────────────────

const APPLICANT_HEADERS = [
  "Event ID", "Event Name", "Event From Date", "Stall Type *", "Full Name *", "Business Name *", "Nature of Business *",
  "Aadhaar Number *", "Caste Category *", "Caste Name", "Mobile Number *", "Product Categories *",
  "Udyam Registration Number", "Email", "Notes",
];
const applicantRow = (o = {}) => {
  const v = {
    event_id: "", event_name: "", event_date: "", stall: "General", name: "Asha Patil", business: "Asha Gruh Udyog",
    nature: "Food processing", aadhaar: aadhaar(), caste: "Open", caste_name: "", mobile: phone(),
    cats: "", udyam: "", email: "", notes: "",
    ...o,
  };
  return [v.event_id, v.event_name, v.event_date, v.stall, v.name, v.business, v.nature, v.aadhaar, v.caste, v.caste_name,
    v.mobile, v.cats || categories[0].name_en, v.udyam, v.email, v.notes];
};
const importApplicants = (rows, opts = {}) => upload("/admin/registrations/import", workbook("Applicants", APPLICANT_HEADERS, rows, opts), opts);

async function makeEvent(o = {}) {
  const r = await call("POST", "/admin/events", {
    body: {
      title_mr: "बाजार पेठ", title_en: o.title_en ?? `Event ${Math.random().toString(36).slice(2, 7)}`, venue_mr: "मैदान",
      start_date: inDays(20), end_date: inDays(21), event_time: "10 AM - 6 PM", venue_map_link: "https://maps.google.com/?q=x",
      contact_phone: "9822012345", total_stalls: 10, quotas: { ews: 2, sponsored: 2 }, district_id: districts.find((d) => d.code === "pune").id,
      ...o,
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.data;
}

before(async () => {
  const cfg = {
    host: process.env.PGHOST || "localhost",
    port: Number(process.env.PGPORT || 5432),
    user: process.env.PGUSER || "postgres",
    password: process.env.PGPASSWORD || "",
  };
  const c = new pg.Client({ ...cfg, database: "postgres" });
  await c.connect();
  await c.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  await c.end();

  const { ensureDatabase, runMigrations } = await import("../migrations/migrate.js");
  await ensureDatabase(TEST_DB, () => {});
  await runMigrations(TEST_DB, () => {});
  const { runSeed } = await import("../seeds/seed.js");
  await runSeed(() => {});
  ({ verhoeffValid } = await import("../src/lib/identity.js"));

  ({ pool } = await import("../src/db/pool.js"));
  const { createApp } = await import("../src/app.js");
  server = createApp().listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}/api/v1`;

  admin = (await call("POST", "/auth/login", { auth: null, body: { email: "admin@test.local", password: "Admin@12345" } })).body.data.token;
  districts = (await call("GET", "/admin/districts")).body.data;
  categories = (await pool.query("SELECT id, name_en FROM categories WHERE status = 'published' AND deleted_at IS NULL ORDER BY display_order, id")).rows;

  const r = await call("POST", "/admin/users", {
    body: { name: "DM Pune", email: "dm.pune@test.local", role: "district_manager", password: "Manager123", district_id: districts.find((d) => d.code === "pune").id },
  });
  assert.equal(r.status, 201);
  pune = (await call("POST", "/auth/login", { auth: null, body: { email: "dm.pune@test.local", password: "Manager123" } })).body.data.token;
});

after(async () => {
  server?.close();
  await pool?.end();
});

test("event template: an .xlsx with the form's columns, examples and the user's districts", async () => {
  const r = await call("GET", "/admin/events/import/template");
  assert.equal(r.status, 200);
  assert.match(r.res.headers.get("content-type"), /spreadsheetml/);
  const wb = XLSX.read(Buffer.from(await r.res.arrayBuffer()), { type: "buffer" });
  assert.deepEqual(wb.SheetNames, ["Events", "Districts", "Instructions"]);
  const rows = XLSX.utils.sheet_to_json(wb.Sheets.Events, { header: 1 });
  assert.equal(rows[0][0], "Event Name (Marathi) *");
  assert.ok(rows[0].includes("Of Which EWS / Reserved"));
  assert.equal(rows.length, 3, "headings + two example rows");
  assert.equal(XLSX.utils.sheet_to_json(wb.Sheets.Districts).length, 36);

  // A district manager's template lists only their district.
  const dm = await call("GET", "/admin/events/import/template", { auth: pune });
  const dmWb = XLSX.read(Buffer.from(await dm.res.arrayBuffer()), { type: "buffer" });
  assert.deepEqual(XLSX.utils.sheet_to_json(dmWb.Sheets.Districts, { header: 1 }).slice(1), [["Pune", "पुणे"]]);

  // The template itself imports cleanly (validated only).
  const dry = await upload("/admin/events/import", Buffer.from(await (await call("GET", "/admin/events/import/template")).res.arrayBuffer()), { fields: { dry_run: "true" } });
  assert.equal(dry.status, 200, JSON.stringify(dry.body));
  assert.equal(dry.body.data.imported, 2, JSON.stringify(dry.body.data.rows));
});

test("event import: same name and venue on other dates is allowed; overlapping dates are duplicates", async () => {
  const before = (await pool.query("SELECT COUNT(*)::int AS n FROM events")).rows[0].n;
  const r = await importEvents([
    eventRow(), // row 2
    eventRow({ from: inDays(20), to: inDays(21) }), // row 3: same event, later dates, ISO format
    eventRow({ title_mr: "  सातारा   बाजार पेठ ", from: ddmmyyyy(inDays(11)), to: ddmmyyyy(inDays(13)) }), // row 4: overlaps row 2
    eventRow({ venue_mr: "शाहू स्टेडियम", venue_en: "Shahu Stadium", from: ddmmyyyy(inDays(11)), to: ddmmyyyy(inDays(11)) }), // row 5: other venue
    eventRow({ title_mr: "", mobile: "12345", from: ddmmyyyy(inDays(5)), to: ddmmyyyy(inDays(4)) }), // row 6
    eventRow({ district: "Atlantis" }), // row 7
    eventRow({ title_en: "Quota", stalls: "5", ews: "3", sponsored: "3" }), // row 8
    eventRow({ title_en: "Bad date", from: "31-02-2027", map: "not a link" }), // row 9
    eventRow({ title_en: "Typed cells", title_mr: "टाइप", district: "  satara ", stalls: 12, ews: 2, sponsored: 1, mobile: 9822012345, status: "Draft", open: "No" }), // row 10
    eventRow({ title_en: "Old name", title_mr: "जुने नाव", district: "Aurangabad" }), // row 11: former district name
    eventRow({ title_en: "Private photo", title_mr: "फोटो", photo: "http://127.0.0.1/secret.jpg" }), // row 12
    eventRow({ title_en: "Bad status", title_mr: "स्थिती", status: "Live", open: "maybe" }), // row 13
  ], {
    // Row 10's From / To Date are real Excel date cells.
    mutate(ws) {
      ws.C10 = { t: "n", v: 25569 + Math.round(Date.parse(`${inDays(40)}T00:00:00Z`) / 86400000), z: "dd-mm-yyyy" };
      ws.D10 = { t: "n", v: 25569 + Math.round(Date.parse(`${inDays(41)}T00:00:00Z`) / 86400000), z: "dd-mm-yyyy" };
    },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const s = r.body.data;
  const row = byRow(s);
  assert.equal(s.total, 12);
  assert.equal(row[2].status, "imported");
  assert.equal(row[3].status, "imported", "same event on different dates");
  assert.equal(row[4].status, "skipped");
  assert.match(row[4].message, /Duplicate of row 2/);
  assert.equal(row[5].status, "imported", "same name at another venue");
  assert.equal(row[6].status, "failed");
  assert.deepEqual(columns(row[6]), ["Event Name (Marathi)", "Mobile Number", "To Date"]);
  assert.equal(row[7].status, "failed");
  assert.match(row[7].errors[0].message, /"Atlantis" is not a district/);
  assert.deepEqual(columns(row[8]), ["Of Which EWS / Reserved"]);
  assert.deepEqual(columns(row[9]), ["From Date", "Venue Map Link"]);
  assert.equal(row[10].status, "imported", JSON.stringify(row[10]));
  assert.equal(row[11].status, "imported", JSON.stringify(row[11]));
  assert.equal(row[12].status, "failed");
  assert.match(row[12].errors[0].message, /not a public internet address/);
  assert.deepEqual(columns(row[13]), ["Registration Open", "Status"]);
  assert.deepEqual([s.imported, s.skipped, s.failed], [5, 1, 6]);
  assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM events")).rows[0].n, before + 5);

  // Stored exactly like a single new event: quotas split, dates, approval.
  const typed = (await call("GET", `/admin/events/${row[10].id}`)).body.data;
  assert.equal(typed.start_date, inDays(40));
  assert.equal(typed.end_date, inDays(41));
  assert.equal(typed.district_code, "satara");
  assert.equal(typed.contact_phone, "9822012345");
  assert.equal(typed.status, "draft");
  assert.equal(typed.registration_open, false);
  assert.equal(typed.approval_status, "approved", "a super admin's events need no approval");
  assert.deepEqual(typed.quotas, { general: { total: 9, available: 9 }, ews: { total: 2, available: 2 }, sponsored: { total: 1, available: 1 } });
  const first = (await call("GET", `/admin/events/${row[2].id}`)).body.data;
  assert.equal(first.status, "published");
  assert.equal(first.registration_open, true);
  assert.equal((await call("GET", `/admin/events/${row[11].id}`)).body.data.district_code, "chh-sambhajinagar");

  // Importing the file again skips what already exists.
  const again = await importEvents([eventRow(), eventRow({ from: ddmmyyyy(inDays(12)), to: ddmmyyyy(inDays(14)) }), eventRow({ from: ddmmyyyy(inDays(60)), to: ddmmyyyy(inDays(60)) })]);
  const a = byRow(again.body.data);
  assert.equal(a[2].status, "skipped");
  assert.match(a[2].message, /Already exists: "Satara Bajar Peth" \(#\d+\) at this venue/);
  assert.equal(a[3].status, "skipped", "overlapping an existing event");
  assert.equal(a[4].status, "imported", "a new date is a new event");

  // A cancelled event does not block a new one on its dates.
  await pool.query("UPDATE events SET status = 'cancelled' WHERE id = $1", [row[5].id]);
  const replaced = await importEvents([eventRow({ venue_mr: "शाहू स्टेडियम", venue_en: "Shahu Stadium", from: ddmmyyyy(inDays(11)), to: ddmmyyyy(inDays(11)) })]);
  assert.equal(replaced.body.data.imported, 1);

  // The import is in the activity log.
  const log = await pool.query("SELECT summary FROM activity_logs WHERE action = 'import' AND entity = 'events' ORDER BY id DESC LIMIT 1");
  assert.match(log.rows[0].summary, /Bulk imported 1 event\(s\) from import\.xlsx/);
});

test("event import: validate-only writes nothing; district managers import into their own district only", async () => {
  const count = async () => (await pool.query("SELECT COUNT(*)::int AS n FROM events")).rows[0].n;
  const n = await count();
  const dry = await importEvents([eventRow({ title_en: "Dry", title_mr: "ड्राय", from: ddmmyyyy(inDays(90)), to: ddmmyyyy(inDays(90)) }), eventRow({ title_en: "Dry", title_mr: "ड्राय", from: ddmmyyyy(inDays(90)), to: ddmmyyyy(inDays(90)) })], { fields: { dry_run: "true" } });
  assert.equal(dry.body.data.dry_run, true);
  assert.deepEqual([dry.body.data.imported, dry.body.data.skipped], [1, 1], "duplicates inside the file are found in a dry run too");
  assert.equal(await count(), n);

  const dm = await importEvents([
    eventRow({ title_en: "Pune DM", title_mr: "पुणे", district: "Pune" }),
    eventRow({ title_en: "Pune DM 2", title_mr: "पुणे २", district: "" }),
    eventRow({ title_en: "Nashik", title_mr: "नाशिक", district: "Nashik" }),
  ], { auth: pune });
  const row = byRow(dm.body.data);
  assert.equal(row[2].status, "imported");
  assert.equal(row[2].message, "Created and sent for approval");
  assert.equal(row[3].status, "imported", "a blank district is the manager's own");
  assert.equal(row[4].status, "failed");
  assert.match(row[4].errors[0].message, /outside the district\(s\) you manage/);
  const created = (await call("GET", `/admin/events/${row[3].id}`, { auth: pune })).body.data;
  assert.equal(created.approval_status, "pending");
  assert.equal(created.district_code, "pune");
});

test("event import: CSV with Marathi text, and refused files", async () => {
  const csv = workbook("Events", EVENT_HEADERS, [eventRow({ title_en: "CSV event", title_mr: "सीएसव्ही मेळा", from: ddmmyyyy(inDays(70)), to: ddmmyyyy(inDays(71)) })], { csv: true });
  const r = await upload("/admin/events/import", csv, { name: "events.csv" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.imported, 1, JSON.stringify(r.body.data.rows));
  const e = (await call("GET", `/admin/events/${r.body.data.rows[0].id}`)).body.data;
  assert.equal(e.title_mr, "सीएसव्ही मेळा");
  assert.equal(e.start_date, inDays(70));

  assert.equal((await upload("/admin/events/import", Buffer.from("hello"), { name: "x.txt" })).status, 422);
  const noHeadings = await upload("/admin/events/import", workbook("Events", ["foo", "bar"], [["1", "2"]]));
  assert.equal(noHeadings.status, 422);
  assert.match(noHeadings.body.error.details[0].message, /column headings were not found/);
  const empty = await upload("/admin/events/import", workbook("Events", EVENT_HEADERS, []));
  assert.equal(empty.status, 422);
  assert.equal((await call("POST", "/admin/events/import", { form: new FormData() })).status, 422);
  assert.equal((await upload("/admin/events/import", csv, { name: "events.csv", auth: null })).status, 401);
});

test("event photo links: a media library photo is reused; internal addresses are refused", async () => {
  const media = await pool.query(
    `INSERT INTO media_assets (filename, original_name, mime_type, size_bytes, url) VALUES ('lib-photo.jpg', 'p.jpg', 'image/jpeg', 100, '/uploads/media/lib-photo.jpg') RETURNING id`
  );
  const r = await importEvents([
    eventRow({ title_en: "Photo", title_mr: "फोटो २", from: ddmmyyyy(inDays(80)), to: ddmmyyyy(inDays(80)), photo: "https://bajarpeth.mahaamrut.org.in/uploads/media/lib-photo.jpg" }),
    eventRow({ title_en: "Meta", title_mr: "मेटा", from: ddmmyyyy(inDays(81)), to: ddmmyyyy(inDays(81)), logo: "http://169.254.169.254/latest/meta-data" }),
    eventRow({ title_en: "Local", title_mr: "लोकल", from: ddmmyyyy(inDays(82)), to: ddmmyyyy(inDays(82)), logo: "http://localhost:4200/x.png" }),
  ]);
  const row = byRow(r.body.data);
  assert.equal(row[2].status, "imported", JSON.stringify(row[2]));
  assert.equal((await call("GET", `/admin/events/${row[2].id}`)).body.data.cover_media_id, media.rows[0].id);
  assert.equal(row[3].status, "failed");
  assert.equal(row[4].status, "failed");
  assert.match(row[4].errors[0].message, /not a public internet address/);

  const { isPublicAddress } = await import("../src/lib/remoteImage.js");
  for (const ip of ["127.0.0.1", "10.1.2.3", "192.168.1.1", "172.20.0.1", "169.254.169.254", "::1", "fd00::1", "::ffff:10.0.0.1", "0.0.0.0"]) {
    assert.equal(isPublicAddress(ip), false, ip);
  }
  for (const ip of ["8.8.8.8", "142.250.183.14", "2606:4700::1111"]) assert.equal(isPublicAddress(ip), true, ip);
});

test("applicant template: columns, options, the user's events", async () => {
  const ev = await makeEvent({ title_en: "Template event" });
  const r = await call("GET", `/admin/registrations/import/template?event_id=${ev.id}`);
  assert.equal(r.status, 200);
  const wb = XLSX.read(Buffer.from(await r.res.arrayBuffer()), { type: "buffer" });
  assert.deepEqual(wb.SheetNames, ["Applicants", "Options", "Events", "Instructions"]);
  const rows = XLSX.utils.sheet_to_json(wb.Sheets.Applicants, { header: 1 });
  assert.equal(rows[0][3], "Stall Type *");
  assert.equal(String(rows[1][0]), String(ev.id), "examples carry the chosen event");
  const options = XLSX.utils.sheet_to_json(wb.Sheets.Options);
  assert.deepEqual(options.slice(0, 3).map((o) => o["Stall Type"]), ["General", "EWS / Reserved", "Sponsored"]);
  assert.ok(options.some((o) => o["Product Categories"] === categories[0].name_en));
  assert.ok(XLSX.utils.sheet_to_json(wb.Sheets.Events).some((e) => e["Event ID"] === ev.id));
  assert.equal((await call("GET", "/admin/registrations/import/template?event_id=999999")).status, 404);

  // The template's example rows are valid applicants.
  const again = await call("GET", `/admin/registrations/import/template?event_id=${ev.id}`);
  const check = await upload("/admin/registrations/import", Buffer.from(await again.res.arrayBuffer()), { fields: { dry_run: "true" } });
  assert.equal(check.status, 200, JSON.stringify(check.body));
  assert.equal(check.body.data.imported, 2, JSON.stringify(check.body.data.rows));
});

test("applicant import: duplicates per event and date conflicts across events are refused", async () => {
  const e1 = await makeEvent({ title_en: "Kothrud Peth", start_date: inDays(10), end_date: inDays(12) });
  const e2 = await makeEvent({ title_en: "Hadapsar Peth", start_date: inDays(12), end_date: inDays(13) }); // overlaps e1
  const e3 = await makeEvent({ title_en: "Baner Peth", start_date: inDays(30), end_date: inDays(31) }); // separate dates
  const p1 = { aadhaar: aadhaar(), mobile: phone() };
  const p3 = aadhaar();

  const r = await importApplicants([
    applicantRow({ event_id: e1.id, aadhaar: p1.aadhaar, mobile: p1.mobile, name: "Person One" }), // 2
    applicantRow({ event_id: e3.id, aadhaar: p1.aadhaar, mobile: p1.mobile, name: "Person One" }), // 3: other dates → ok
    applicantRow({ event_id: e2.id, aadhaar: p1.aadhaar, name: "Person One" }), // 4: overlaps row 2 by Aadhaar
    applicantRow({ event_id: e1.id, mobile: p1.mobile, name: "Same Mobile" }), // 5: same event, same mobile
    applicantRow({ event_id: e1.id, aadhaar: "123456789012", mobile: "5555", stall: "VIP", cats: "Spaceships", nature: "Pirate" }), // 6
    applicantRow({ event_name: "hadapsar  peth", event_date: ddmmyyyy(inDays(12)), aadhaar: p3, name: "By Name" }), // 7
    applicantRow({ name: "Fallback" }), // 8: uses the event chosen in the window (e3)
    applicantRow({ event_id: e3.id, stall: "EWS / Reserved", caste: "SC", caste_name: "", name: "No caste name" }), // 9
    applicantRow({ event_id: e3.id, aadhaar: "2.34568E+11", name: "Scientific" }), // 10
    applicantRow({ event_id: e3.id, stall: "ews", caste: "Open", name: "Wrong quota" }), // 11
    applicantRow({ event_id: e3.id, udyam: "UDYAM-12", email: "not-an-email", name: "Bad optional" }), // 12
    applicantRow({ event_id: 999999, name: "No event" }), // 13
    applicantRow({
      event_id: e3.id, stall: "Sponsored", caste: "VJ/NT", caste_name: "Banjara", name: "Typed", nature: "Artisan / handicrafts",
      cats: `${categories[0].name_en}, ${categories[1].name_en.toUpperCase()}`, udyam: "udyam-mh-26-0012345", email: "Typed@Example.com",
    }), // 14
  ], {
    fields: { event_id: e3.id },
    // Row 14's Aadhaar and mobile are number cells (as Excel stores typed digits).
    mutate(ws) {
      ws.H14 = { t: "n", v: Number(aadhaar()) };
      ws.K14 = { t: "n", v: 9812345678 };
    },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const s = r.body.data;
  const row = byRow(s);
  assert.equal(row[2].status, "imported", JSON.stringify(row[2]));
  assert.equal(row[3].status, "imported", "same person on non-overlapping dates");
  assert.equal(row[4].status, "skipped");
  assert.match(row[4].message, /Conflicts with row 2 in this file: already being registered in "Kothrud Peth" \(.+\) on overlapping dates \(same Aadhaar Number\)/);
  assert.equal(row[5].status, "skipped");
  assert.match(row[5].message, /Duplicate of row 2 in this file \(same Mobile Number for this event\)/);
  assert.equal(row[6].status, "failed");
  assert.deepEqual(columns(row[6]), ["Aadhaar Number", "Mobile Number", "Nature of Business", "Product Categories", "Stall Type"]);
  assert.match(row[6].errors.find((e) => e.column === "Product Categories").message, /Unknown product category: Spaceships/);
  assert.equal(row[7].status, "imported");
  assert.equal(row[7].event_id, e2.id);
  assert.equal(row[8].status, "imported");
  assert.equal(row[8].event_id, e3.id);
  assert.deepEqual(columns(row[9]), ["Caste Name"]);
  assert.deepEqual(columns(row[10]), ["Aadhaar Number"]);
  assert.match(row[10].errors[0].message, /lost digits/);
  assert.deepEqual(columns(row[11]), ["Stall Type"]);
  assert.deepEqual(columns(row[12]), ["Email", "Udyam Registration Number"]);
  assert.deepEqual(columns(row[13]), ["Event ID"]);
  assert.equal(row[14].status, "imported", JSON.stringify(row[14]));
  assert.deepEqual([s.total, s.imported, s.skipped, s.failed], [13, 5, 2, 6]);

  // Stored like a manager's single entry.
  const typed = (await call("GET", `/admin/registrations/${row[14].id}`)).body.data;
  assert.equal(typed.quota_type, "sponsored");
  assert.equal(typed.caste_category, "vjnt");
  assert.equal(typed.caste_name, "Banjara");
  assert.equal(typed.phone, "9812345678");
  // Email and Udyam are switched off in the default form: checked, reported, not stored.
  assert.match(row[14].message, /Email, Udyam Registration Number not stored \(switched off in the form builder\)/);
  assert.equal(typed.email, "");
  assert.equal(typed.nature_of_business, "Artisan / handicrafts");
  assert.equal(typed.source, "manager");
  assert.equal(typed.status, "pending");
  assert.equal(typed.category_ids.length, 2);
  const e3Now = (await call("GET", `/admin/events/${e3.id}`)).body.data;
  assert.equal(e3Now.quotas.sponsored.available, 1, "the sponsored stall was taken");

  // A later import is checked against the database.
  const again = await importApplicants([
    applicantRow({ event_id: e1.id, aadhaar: p1.aadhaar, name: "Person One" }), // same event
    applicantRow({ event_id: e2.id, mobile: p1.mobile, name: "Person One" }), // overlapping event, by mobile
    applicantRow({ event_id: e2.id, aadhaar: p3, name: "By Name" }), // already in e2
  ]);
  const a = byRow(again.body.data);
  assert.equal(a[2].status, "skipped");
  assert.match(a[2].message, /^Already registered for this event \(TBP-\d{4}-[0-9A-F]{6}, same Aadhaar Number\)$/);
  assert.equal(a[3].status, "skipped");
  assert.match(a[3].message, /^Already registered in "Kothrud Peth" \(.+\) on overlapping dates \(TBP-.+, same Mobile Number\)$/);
  assert.equal(a[4].status, "skipped");

  // With the fields switched on in the form builder they are stored.
  const form = (await call("GET", "/admin/forms/vendor_registration")).body.data;
  const fields = form.fields.map((f) => (["email", "udyam_number"].includes(f.key) ? { ...f, enabled: true } : f));
  assert.equal((await call("PUT", "/admin/forms/vendor_registration", { body: { title: form.title, fields } })).status, 200);
  const stored = await importApplicants([applicantRow({ event_id: e3.id, udyam: "udyam-mh-26-0012345", email: "Typed@Example.com" })]);
  const storedRow = stored.body.data.rows[0];
  assert.equal(storedRow.status, "imported", JSON.stringify(storedRow));
  assert.doesNotMatch(storedRow.message, /not stored/);
  const withOptional = (await call("GET", `/admin/registrations/${storedRow.id}`)).body.data;
  assert.equal(withOptional.email, "typed@example.com");
  assert.equal(withOptional.udyam_number, "UDYAM-MH-26-0012345");

  // A rejected application no longer blocks the person.
  await pool.query("UPDATE vendor_registrations SET status = 'rejected' WHERE id = $1", [row[7].id]);
  const retry = await importApplicants([applicantRow({ event_id: e2.id, aadhaar: p3, name: "By Name" })]);
  assert.equal(retry.body.data.imported, 1, JSON.stringify(retry.body.data.rows));
});

test("applicant import: stalls are taken first come, then the waitlist; dry runs write nothing", async () => {
  const ev = await makeEvent({ title_en: "Tiny", start_date: inDays(50), end_date: inDays(50), total_stalls: 1, quotas: { ews: 0, sponsored: 0 } });
  const count = async () => (await pool.query("SELECT COUNT(*)::int AS n FROM vendor_registrations")).rows[0].n;
  const n = await count();
  const dry = await importApplicants([applicantRow(), applicantRow()], { fields: { event_id: ev.id, dry_run: "true" } });
  assert.equal(dry.body.data.imported, 2);
  assert.match(dry.body.data.rows[0].message, /^Ready to import into "Tiny"/);
  assert.equal(await count(), n);

  const r = await importApplicants([applicantRow(), applicantRow()], { fields: { event_id: ev.id } });
  const [first, second] = r.body.data.rows;
  assert.match(first.message, /Pending review/);
  assert.match(second.message, /Waitlisted/);
  const e = (await call("GET", `/admin/events/${ev.id}`)).body.data;
  assert.deepEqual(e.quotas.general, { total: 1, available: 0 });
  assert.equal((await call("GET", `/admin/registrations/${second.id}`)).body.data.status, "waitlisted");
});

test("applicant import: district managers import into their own district's events only", async () => {
  const own = await makeEvent({ title_en: "Pune own", start_date: inDays(55), end_date: inDays(55) });
  const other = await makeEvent({ title_en: "Nashik other", start_date: inDays(56), end_date: inDays(56), district_id: districts.find((d) => d.code === "nashik").id });
  const r = await importApplicants([applicantRow({ event_id: own.id }), applicantRow({ event_id: other.id })], { auth: pune });
  const row = byRow(r.body.data);
  assert.equal(row[2].status, "imported");
  assert.equal(row[3].status, "failed");
  assert.match(row[3].errors[0].message, /No event with ID \d+ in the district\(s\) you manage/);
  assert.equal((await importApplicants([applicantRow()], { auth: pune, fields: { event_id: other.id } })).status, 404);
  const tpl = await call("GET", "/admin/registrations/import/template", { auth: pune });
  const wb = XLSX.read(Buffer.from(await tpl.res.arrayBuffer()), { type: "buffer" });
  const ids = XLSX.utils.sheet_to_json(wb.Sheets.Events).map((x) => x["Event ID"]);
  assert.ok(ids.includes(own.id) && !ids.includes(other.id));

  // A cancelled event takes no applicants.
  await pool.query("UPDATE events SET status = 'cancelled' WHERE id = $1", [own.id]);
  const cancelled = await importApplicants([applicantRow({ event_id: own.id })]);
  assert.match(cancelled.body.data.rows[0].errors[0].message, /is cancelled/);
});

test("single entry still works alongside the import (no regression)", async () => {
  const ev = await makeEvent({ title_en: "Single", start_date: inDays(65), end_date: inDays(65) });
  const r = await call("POST", "/admin/registrations", {
    body: {
      event_id: ev.id, quota_type: "general", name: "Single Entry", business_name: "Single Biz", nature_of_business: "food_processing",
      product_categories: [categories[0].id], aadhaar: aadhaar(), caste_category: "open", phone: phone(),
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const ev2 = await makeEvent({ title_en: "Single 2", start_date: inDays(66), end_date: inDays(66) });
  assert.equal(ev2.approval_status, "approved");
});

test("entry source: imported records are flagged with their upload's batch; single entries and public bookings are not", async () => {
  // Manual entries (the forms) are never marked as imported.
  const manualEvent = await makeEvent({ title_en: "Manual source", start_date: inDays(100), end_date: inDays(100) });
  assert.equal(manualEvent.is_imported, false);
  assert.equal(manualEvent.import_batch, "");
  assert.equal(manualEvent.entry_source, "manual");
  const manualApp = await call("POST", "/admin/registrations", {
    body: {
      event_id: manualEvent.id, quota_type: "general", name: "Manual Person", business_name: "Manual Biz", nature_of_business: "food_processing",
      product_categories: [categories[0].id], aadhaar: aadhaar(), caste_category: "open", phone: phone(),
    },
  });
  assert.equal(manualApp.status, 201);
  assert.equal(manualApp.body.data.entry_source, "manual");
  assert.equal(manualApp.body.data.is_imported, false);
  const online = await call("POST", "/public/registrations", {
    auth: null,
    body: {
      event_id: manualEvent.id, name: "Online Person", business_name: "Online Biz", nature_of_business: "food_processing",
      product_categories: [categories[0].id], aadhaar: aadhaar(), caste_category: "open", phone: phone(), consent: true,
    },
  });
  assert.equal(online.status, 201, JSON.stringify(online.body));

  // A dry run marks nothing and has no batch.
  const dry = await importEvents([eventRow({ title_en: "Src dry", title_mr: "स्रोत", from: ddmmyyyy(inDays(101)), to: ddmmyyyy(inDays(101)) })], { fields: { dry_run: "true" } });
  assert.equal(dry.body.data.batch, null);

  const ev = await importEvents([
    eventRow({ title_en: "Src imported", title_mr: "स्रोत", from: ddmmyyyy(inDays(101)), to: ddmmyyyy(inDays(101)) }),
    eventRow({ title_en: "Src imported 2", title_mr: "स्रोत २", from: ddmmyyyy(inDays(102)), to: ddmmyyyy(inDays(102)) }),
  ]);
  const batch = ev.body.data.batch;
  assert.match(batch, /^IMP-\d{8}-[0-9A-F]{6}$/);
  const imported = (await call("GET", `/admin/events/${ev.body.data.rows[0].id}`)).body.data;
  assert.equal(imported.is_imported, true);
  assert.equal(imported.import_batch, batch);
  assert.equal(imported.entry_source, "bulk_import");

  const apps = await importApplicants([applicantRow({ event_id: manualEvent.id }), applicantRow({ event_id: manualEvent.id })]);
  const appBatch = apps.body.data.batch;
  assert.notEqual(appBatch, batch, "every upload has its own batch");
  const app = (await call("GET", `/admin/registrations/${apps.body.data.rows[0].id}`)).body.data;
  assert.equal(app.entry_source, "bulk_import");
  assert.equal(app.import_batch, appBatch);
  assert.equal(app.source, "manager", "the existing source column is unchanged");

  // List filters: events bulk_import / manual (and by batch).
  const list = async (url) => (await call("GET", url)).body;
  const evImported = await list("/admin/events?source=bulk_import&limit=100");
  assert.ok(evImported.data.length > 0 && evImported.data.every((e) => e.is_imported && e.entry_source === "bulk_import"));
  const evManual = await list("/admin/events?source=manual&limit=100");
  assert.ok(evManual.data.some((e) => e.id === manualEvent.id) && evManual.data.every((e) => !e.is_imported));
  const all = await list("/admin/events?limit=1");
  assert.equal(all.meta.total, evImported.meta.total + evManual.meta.total, "the two sources partition the list");
  assert.equal((await list(`/admin/events?batch=${batch}`)).meta.total, 2);
  assert.equal((await call("GET", "/admin/events?source=nonsense")).status, 422);

  // Applicants: bulk_import / manual / online.
  const reg = (source) => list(`/admin/registrations?event=${manualEvent.id}&source=${source}&limit=100`);
  assert.deepEqual((await reg("bulk_import")).data.map((r) => r.entry_source), ["bulk_import", "bulk_import"]);
  assert.deepEqual((await reg("manual")).data.map((r) => r.name), ["Manual Person"]);
  assert.deepEqual((await reg("online")).data.map((r) => r.name), ["Online Person"]);
  assert.equal((await list(`/admin/registrations?event=${manualEvent.id}&limit=100`)).meta.total, 4);
  assert.equal((await list(`/admin/registrations?batch=${appBatch}`)).meta.total, 2);

  // The flag is not published on the public site.
  const pub = (await call("GET", `/public/events/${imported.id}`, { auth: null })).body.data;
  assert.equal(pub.is_imported, undefined);
});

// ── JSON transport (the admin panel reads the file in the browser) ──────────
// Production's firewall refuses request bodies over 8 KB, so the panel sends
// the sheet's cells as JSON segments, in pieces when needed. These tests send
// the same files that way and expect exactly what the file upload gives.

// The grid of a file as segments in pieces of at most `budget` bytes: whole
// rows when they fit, else cell by cell, a long cell in several pieces.
function pieces(grid, budget) {
  const size = (v) => Buffer.byteLength(JSON.stringify(v));
  const out = [];
  let cur = [];
  let used = 0;
  const push = (seg) => {
    const n = size(seg) + 1;
    if (cur.length && used + n > budget) {
      out.push(cur);
      cur = [];
      used = 0;
    }
    cur.push(seg);
    used += n;
  };
  for (const { row, cells } of grid) {
    if (size({ row, col: 0, cells }) <= budget) {
      push({ row, col: 0, cells });
      continue;
    }
    cells.forEach((text, col) => {
      if (text === "") return;
      const chars = Array.from(text);
      for (let i = 0; i < chars.length; i += 20) push({ row, col, cells: [chars.slice(i, i + 20).join("")] });
    });
  }
  if (cur.length) out.push(cur);
  return out;
}

async function sendJson(url, buffer, { name = "import.xlsx", auth = admin, fields = {}, sheetName, budget = 700, inline = false } = {}) {
  const { sheetGrid } = await import("../src/lib/spreadsheet.js");
  const grid = sheetGrid(buffer, name, { sheetName });
  const body = { file_name: name, ...fields };
  if (fields.dry_run !== undefined) body.dry_run = fields.dry_run === "true" || fields.dry_run === true;
  if (inline) return call("POST", url, { auth, body: { ...body, rows: grid.map((g) => ({ row: g.row, col: 0, cells: g.cells })) } });
  let uploadId;
  for (const segments of pieces(grid, budget)) {
    const r = await call("POST", `${url}/chunks`, { auth, body: { upload_id: uploadId, segments } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    uploadId = r.body.data.upload_id;
  }
  const r = await call("POST", url, { auth, body: { ...body, upload_id: uploadId } });
  r.uploadId = uploadId;
  return r;
}

// Summaries without what differs from one upload to the next.
const comparable = (s) => ({ ...s, batch: null, rows: s.rows.map(({ id, ...r }) => r) });

test("JSON import: the same file gives the same summary as the file upload, sent whole or in pieces", async () => {
  const ev = await makeEvent({ title_en: "Json target", start_date: inDays(120), end_date: inDays(121) });
  const dup = aadhaar();
  const eventsFile = workbook("Events", EVENT_HEADERS, [
    eventRow({ title_en: "Json Ev", title_mr: "जेसन पेठ", from: ddmmyyyy(inDays(122)), to: ddmmyyyy(inDays(123)), desc_mr: "मराठी ".repeat(60) }),
    eventRow({ title_en: "Json Ev", title_mr: "जेसन पेठ", from: ddmmyyyy(inDays(123)), to: ddmmyyyy(inDays(124)) }), // overlaps row 2
    eventRow({ title_en: "Bad", title_mr: "", mobile: "12", stalls: "x" }),
  ], {
    // A real date cell and a number cell, as Excel stores them.
    mutate: (ws) => { ws.C4 = { t: "n", v: 46400, z: "dd-mm-yyyy" }; ws.K4 = { t: "n", v: 9822012345 }; },
  });
  const viaFile = await upload("/admin/events/import", eventsFile, { fields: { dry_run: "true" } });
  const viaJson = await sendJson("/admin/events/import", eventsFile, { fields: { dry_run: "true" }, sheetName: "Events" });
  const viaInline = await sendJson("/admin/events/import", eventsFile, { fields: { dry_run: "true" }, sheetName: "Events", inline: true });
  assert.equal(viaJson.status, 200, JSON.stringify(viaJson.body));
  assert.deepEqual(comparable(viaJson.body.data), comparable(viaFile.body.data));
  assert.deepEqual(comparable(viaInline.body.data), comparable(viaFile.body.data));
  assert.deepEqual([viaJson.body.data.imported, viaJson.body.data.skipped, viaJson.body.data.failed], [1, 1, 1]);

  const appsFile = workbook("Applicants", APPLICANT_HEADERS, [
    applicantRow({ aadhaar: dup }),
    applicantRow({ aadhaar: dup }), // same Aadhaar, same event
    applicantRow({ aadhaar: "1234", stall: "Nope" }),
  ], { csv: true });
  const fields = { event_id: ev.id, dry_run: "true" };
  const aFile = await upload("/admin/registrations/import", appsFile, { name: "a.csv", fields });
  const aJson = await sendJson("/admin/registrations/import", appsFile, { name: "a.csv", fields, budget: 400 });
  assert.equal(aJson.status, 200, JSON.stringify(aJson.body));
  assert.deepEqual(comparable(aJson.body.data), comparable(aFile.body.data));
  assert.deepEqual([aJson.body.data.imported, aJson.body.data.skipped, aJson.body.data.failed], [1, 1, 1]);
});

test("JSON import: imports for real, flags the records, then forgets the upload", async () => {
  const ev = await makeEvent({ title_en: "Json real", start_date: inDays(130), end_date: inDays(130) });
  const r = await sendJson("/admin/registrations/import", workbook("Applicants", APPLICANT_HEADERS, [applicantRow(), applicantRow()]),
    { fields: { event_id: ev.id }, name: "real.xlsx" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.imported, 2);
  assert.match(r.body.data.batch, /^IMP-/);
  const app = (await call("GET", `/admin/registrations/${r.body.data.rows[0].id}`)).body.data;
  assert.equal(app.is_imported, true);
  assert.equal(app.import_batch, r.body.data.batch);
  const logged = await pool.query("SELECT 1 FROM activity_logs WHERE summary LIKE $1", [`%from real.xlsx as ${r.body.data.batch}%`]);
  assert.equal(logged.rowCount, 1, "the audit trail names the file");

  // The pieces are gone: the same upload cannot be imported twice.
  const again = await call("POST", "/admin/registrations/import", { body: { upload_id: r.uploadId, event_id: ev.id } });
  assert.equal(again.status, 404);
  assert.equal(again.body.error.code, "IMPORT_UPLOAD_NOT_FOUND");
  assert.equal((await pool.query("SELECT COUNT(*)::int n FROM import_upload_parts WHERE upload_id = $1", [r.uploadId])).rows[0].n, 0);

  // A dry run keeps them, so "Import" after "Validate" sends nothing again.
  const evRows = workbook("Events", EVENT_HEADERS, [eventRow({ title_en: "Json kept", title_mr: "ठेवले", from: ddmmyyyy(inDays(131)), to: ddmmyyyy(inDays(131)) })]);
  const dry = await sendJson("/admin/events/import", evRows, { fields: { dry_run: "true" } });
  assert.equal(dry.body.data.imported, 1);
  const real = await call("POST", "/admin/events/import", { body: { upload_id: dry.uploadId, file_name: "import.xlsx" } });
  assert.equal(real.status, 200);
  assert.equal(real.body.data.dry_run, false);
  assert.equal(real.body.data.imported, 1);
  assert.equal((await call("GET", `/admin/events/${real.body.data.rows[0].id}`)).body.data.entry_source, "bulk_import");
});

test("JSON import: uploads are private to their user and kind; bad payloads are refused clearly", async () => {
  const file = workbook("Events", EVENT_HEADERS, [eventRow({ title_en: "Private", district: "Pune", from: ddmmyyyy(inDays(140)), to: ddmmyyyy(inDays(140)) })]);
  const dry = await sendJson("/admin/events/import", file, { fields: { dry_run: "true" } });
  // Another user, or the applicants import, cannot read this upload.
  assert.equal((await call("POST", "/admin/events/import", { auth: pune, body: { upload_id: dry.uploadId, dry_run: true } })).status, 404);
  assert.equal((await call("POST", "/admin/registrations/import", { body: { upload_id: dry.uploadId, dry_run: true } })).status, 404);
  assert.equal((await call("POST", "/admin/events/import/chunks", { auth: pune, body: { upload_id: dry.uploadId, segments: [{ row: 1, cells: ["x"] }] } })).status, 404);

  const bad = async (url, body) => {
    const r = await call("POST", url, { body });
    assert.equal(r.status, 422, `${url} ${JSON.stringify(body)} → ${r.status} ${JSON.stringify(r.body)}`);
    return r.body.error.details;
  };
  assert.equal((await bad("/admin/events/import", {}))[0].message, "Choose an Excel or CSV file to import");
  await bad("/admin/events/import", { rows: [] });
  await bad("/admin/events/import/chunks", { segments: [{ row: 0, cells: ["x"] }] });
  await bad("/admin/events/import/chunks", { segments: [{ row: 1, cells: [{ x: 1 }] }] });
  await bad("/admin/events/import/chunks", { upload_id: "not-a-uuid", segments: [{ row: 1, cells: ["x"] }] });
  await bad("/admin/events/import/chunks", { segments: [{ row: 1, col: 199, cells: ["a", "b"] }] });
  assert.match((await bad("/admin/events/import", { rows: [{ row: 1, cells: ["just", "text"] }] }))[0].message, /column headings were not found/);
  assert.match((await bad("/admin/events/import", { rows: [{ row: 1, cells: EVENT_HEADERS }] }))[0].message, /no data rows/);
  const tooMany = Array.from({ length: 1012 }, (_, i) => ({ row: i + 1, cells: i ? ["a", "b"] : EVENT_HEADERS }));
  assert.match((await bad("/admin/events/import", { rows: tooMany }))[0].message, /at most 1000 rows/);

  // Signed out: 401 as for any admin call.
  assert.equal((await call("POST", "/admin/events/import/chunks", { auth: null, body: { segments: [{ row: 1, cells: ["x"] }] } })).status, 401);
});
