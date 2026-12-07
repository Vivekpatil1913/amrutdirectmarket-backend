import crypto from "crypto";
import path from "path";
import multer from "multer";
import * as XLSX from "xlsx";
import { AppError } from "./errors.js";

// Bulk imports from Excel (.xlsx / .xls) and CSV files: reading a sheet into
// rows keyed by column, turning Excel's cell types (numbers, dates, scientific
// notation) back into the exact text an admin typed, and writing the sample
// templates.

export const IMPORT_MAX_MB = 5;
export const IMPORT_MAX_ROWS = 1000;
export const IMPORT_EXTENSIONS = [".xlsx", ".xls", ".csv"];
const IMPORT_FORMATS_MESSAGE = `Upload an Excel (.xlsx, .xls) or CSV file of at most ${IMPORT_MAX_MB} MB`;

// The file is read from memory and never stored.
export const uploadSpreadsheet = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: IMPORT_MAX_MB * 1024 * 1024, files: 1, fields: 10 },
  fileFilter(_req, file, cb) {
    if (IMPORT_EXTENSIONS.includes(path.extname(file.originalname ?? "").toLowerCase())) return cb(null, true);
    cb(new AppError("VALIDATION_ERROR", IMPORT_FORMATS_MESSAGE, 422, [{ field: "file", message: IMPORT_FORMATS_MESSAGE }]));
  },
});

// Turns multer's "file too large" into a clear validation message.
export function spreadsheetTooLarge(err, _req, _res, next) {
  if (err?.code === "LIMIT_FILE_SIZE") {
    return next(new AppError("FILE_TOO_LARGE", `The file is larger than ${IMPORT_MAX_MB} MB`, 413,
      [{ field: "file", message: `The file can be at most ${IMPORT_MAX_MB} MB` }]));
  }
  return next(err);
}

// "Event Name (Marathi) *" → "eventnamemarathi": headers match whatever their
// case, spacing, punctuation or required-marker.
export const headerKey = (value) => String(value ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");

// Compares values typed by people: case, extra spaces and the characters
// around words do not matter ("EWS / Reserved" = "ews/reserved").
export const looseKey = (value) => String(value ?? "").normalize("NFC").toLowerCase().replace(/[\s\-_/().,&]+/g, "");

// Collapsed, lower-case text for duplicate checks ("  Pune  Peth " = "pune peth").
export const normalizeText = (value) => String(value ?? "").normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();

const pad = (n) => String(n).padStart(2, "0");

// A number cell as the digits it holds: Excel keeps 12-digit Aadhaar and
// 10-digit mobile numbers exactly, even when it shows them as 2.34568E+11.
function numberText(v) {
  if (Number.isInteger(v)) return Number.isSafeInteger(v) ? String(v) : BigInt(Math.round(v)).toString();
  return String(v);
}

// A cell's value as trimmed text. Dates (cells formatted as dates) come back
// as YYYY-MM-DD, read from Excel's day number without any time-zone shift.
function cellText(cell) {
  if (!cell || cell.v === undefined || cell.v === null) return "";
  if (cell.t === "n") {
    if (cell.z && XLSX.SSF.is_date(cell.z)) {
      const d = XLSX.SSF.parse_date_code(cell.v);
      if (d) return `${d.y}-${pad(d.m)}-${pad(d.d)}`;
    }
    return numberText(cell.v);
  }
  if (cell.t === "d" && cell.v instanceof Date) {
    const d = cell.v;
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }
  if (cell.t === "b") return cell.v ? "TRUE" : "FALSE";
  if (cell.t === "e") return "";
  return String(cell.v).replace(/ /g, " ").trim();
}

// Reads the first sheet (or the one named `sheetName`) into
// [{ row, values: { key: text } }], one per non-empty row. `columns` is
// [{ key, header, aliases }]; the header row is the first row naming at least
// one known column. Unknown columns are ignored.
export function readSheet(buffer, filename, columns, { sheetName } = {}) {
  const ext = path.extname(filename ?? "").toLowerCase();
  let wb;
  try {
    wb = ext === ".csv"
      // CSV as UTF-8 text (Marathi), every value kept as typed: no guessing of
      // numbers or dates that could change an Aadhaar or a date.
      ? XLSX.read(buffer.toString("utf8").replace(/^﻿/, ""), { type: "string", raw: true, dense: false })
      : XLSX.read(buffer, { type: "buffer", cellDates: false, cellNF: true, dense: false });
  } catch {
    throw invalidFile("The file could not be read. Save it as .xlsx, .xls or .csv and try again.");
  }
  const name = (sheetName && wb.SheetNames.find((n) => headerKey(n) === headerKey(sheetName))) || wb.SheetNames[0];
  const sheet = name && wb.Sheets[name];
  if (!sheet || !sheet["!ref"]) throw invalidFile("The file has no rows");

  const range = XLSX.utils.decode_range(sheet["!ref"]);
  const byHeader = new Map();
  for (const c of columns) for (const h of [c.header, ...(c.aliases ?? [])]) byHeader.set(headerKey(h), c.key);

  // The header row: the first of the first 10 rows naming a known column.
  let headerRow = -1;
  let map = new Map();
  for (let r = range.s.r; r <= Math.min(range.e.r, range.s.r + 9) && headerRow < 0; r += 1) {
    const found = new Map();
    for (let c = range.s.c; c <= range.e.c; c += 1) {
      const key = byHeader.get(headerKey(cellText(sheet[XLSX.utils.encode_cell({ r, c })])));
      if (key && ![...found.values()].includes(key)) found.set(c, key);
    }
    if (found.size >= 2) {
      headerRow = r;
      map = found;
    }
  }
  if (headerRow < 0) {
    throw invalidFile("The column headings were not found. Download the sample template and keep its first row of headings.");
  }

  const rows = [];
  for (let r = headerRow + 1; r <= range.e.r; r += 1) {
    const values = {};
    let any = false;
    for (const [c, key] of map) {
      const v = cellText(sheet[XLSX.utils.encode_cell({ r, c })]);
      values[key] = v;
      if (v !== "") any = true;
    }
    if (!any) continue;
    rows.push({ row: r + 1, values });
    if (rows.length > IMPORT_MAX_ROWS) throw invalidFile(`A file can hold at most ${IMPORT_MAX_ROWS} rows; split it into smaller files`);
  }
  if (!rows.length) throw invalidFile("The file has no data rows below the headings");
  return { rows, headers: [...map.values()] };
}

const invalidFile = (message) => new AppError("VALIDATION_ERROR", message, 422, [{ field: "file", message }]);

// DD-MM-YYYY, DD/MM/YYYY, DD.MM.YYYY, YYYY-MM-DD (also with "/") or an Excel
// date → YYYY-MM-DD; "" when it is not a real calendar date.
export function parseDate(value) {
  const v = String(value ?? "").trim();
  let y, m, d;
  let match = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(v);
  if (match) [, y, m, d] = match;
  else if ((match = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(v))) [, d, m, y] = match;
  else if (/^\d{5}$/.test(v)) {
    // A bare Excel day number (a date cell exported without its format).
    const p = XLSX.SSF.parse_date_code(Number(v));
    if (!p) return "";
    [y, m, d] = [p.y, p.m, p.d];
  } else return "";
  const iso = `${y}-${pad(m)}-${pad(d)}`;
  const t = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === iso ? iso : "";
}

// Yes / No columns; `fallback` when the cell is empty, null when unreadable.
export function parseBool(value, fallback) {
  const v = looseKey(value);
  if (v === "") return fallback;
  if (["yes", "y", "true", "1", "open", "opened", "on", "होय"].includes(v)) return true;
  if (["no", "n", "false", "0", "closed", "close", "off", "नाही"].includes(v)) return false;
  return null;
}

// A 12-digit Aadhaar or 10-digit mobile typed as text, with spaces, hyphens,
// or turned into scientific notation by a CSV round trip. Returns the digits,
// or { error } when Excel has already lost digits ("2.34568E+11").
export function digitText(value) {
  const v = String(value ?? "").trim();
  if (/^\d+(\.\d+)?e\+\d+$/i.test(v)) {
    const [mantissa, exp] = v.toLowerCase().split("e+");
    const decimals = (mantissa.split(".")[1] ?? "").length;
    if (decimals > Number(exp)) return { error: true };
    // Digits after the point fit, but any beyond them were rounded away when
    // Excel showed fewer than the number holds: refuse rather than guess.
    if (Number(exp) - decimals > 0) return { error: true };
    return { value: mantissa.replace(".", "") };
  }
  return { value: v.replace(/[\s\-.]/g, "").replace(/^'/, "") };
}

// ── Templates ──────────────────────────────────────────────────────────────

// An .xlsx workbook: the data sheet (headings + example rows) first, then
// any reference sheets. `textColumns` are written as text cells so Excel keeps
// leading zeros and long numbers.
export function buildWorkbook(sheets) {
  const wb = XLSX.utils.book_new();
  for (const s of sheets) {
    const ws = XLSX.utils.aoa_to_sheet([s.headers, ...(s.rows ?? [])]);
    ws["!cols"] = s.headers.map((h, i) => ({ wch: s.widths?.[i] ?? Math.min(48, Math.max(14, String(h).length + 4)) }));
    for (const c of s.textColumns ?? []) {
      for (let r = 1; r <= (s.rows?.length ?? 0); r += 1) {
        const cell = ws[XLSX.utils.encode_cell({ r, c })];
        if (!cell) continue;
        cell.t = "s";
        cell.v = String(cell.v);
        cell.z = "@";
      }
    }
    XLSX.utils.book_append_sheet(wb, ws, s.name);
  }
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx", compression: true });
}

export function sendWorkbook(res, buffer, filename) {
  res.set({
    "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "Content-Disposition": `attachment; filename="${filename}"`,
    "Cache-Control": "private, no-store",
  });
  return res.send(buffer);
}

// The id stamped on every record of one upload (records.import_batch), e.g.
// IMP-20261207-4F9A2C, so the records of an upload can be found together.
export function newImportBatch(now = new Date()) {
  const ist = new Date(now.getTime() + 330 * 60000).toISOString().slice(0, 10).replace(/-/g, "");
  return `IMP-${ist}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
}

// The summary every import returns: one entry per data row.
export function summarize(results, { dryRun, batch = null }) {
  const count = (s) => results.filter((r) => r.status === s).length;
  return {
    dry_run: dryRun,
    batch: dryRun ? null : batch,
    total: results.length,
    imported: count("imported"),
    skipped: count("skipped"),
    failed: count("failed"),
    rows: results,
  };
}
