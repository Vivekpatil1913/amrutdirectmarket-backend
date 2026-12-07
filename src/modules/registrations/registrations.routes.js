import { Router } from "express";
import rateLimit from "express-rate-limit";
import { env } from "../../config/env.js";
import { districtScope, requirePortal, requireSuperadmin } from "../../middleware/auth.js";
import { uploadBookingFiles } from "../../middleware/upload.js";
import { asyncHandler, paginated, parseOrThrow, success, validation } from "../../lib/errors.js";
import { idParam } from "../../lib/validators.js";
import * as service from "./registrations.service.js";
import { applicantTemplate, importApplicants } from "./registrations.import.js";
import { sendWorkbook, spreadsheetTooLarge, uploadSpreadsheet } from "../../lib/spreadsheet.js";
import { discardUpload, jsonImportSource, stageChunk } from "../../lib/importUploads.js";

const optionalEventId = (value) => (value ? parseOrThrow(idParam, String(value)) : null);

const id = (req) => parseOrThrow(idParam, req.params.id);

const submitLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: env.isTest ? 1000 : 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: { code: "RATE_LIMITED", message: "Too many applications from this connection. Please try again later." } },
});

// Multipart bookings carry the answers as a JSON `payload` field next to the
// uploaded files (one per file field, named by its key); plain JSON bodies
// are accepted for bookings without files.
function bookingBody(req) {
  if (!req.is("multipart/form-data")) return req.body;
  try {
    return JSON.parse(req.body?.payload ?? "{}");
  } catch {
    throw validation([{ field: "payload", message: "Malformed booking data" }]);
  }
}

export const publicRegistrations = Router();
publicRegistrations.post("/", submitLimit, uploadBookingFiles.any(), asyncHandler(async (req, res) => {
  const uploads = req.files ?? [];
  let body;
  try {
    body = bookingBody(req);
  } catch (err) {
    await service.discard(uploads);
    throw err;
  }
  const row = await service.submit(body, uploads, { ip: req.ip, userAgent: req.get("user-agent") });
  return success(res, { reference_no: row.reference_no, status: row.status, available: row.available ?? null }, 201);
}));

// Applicant CRM for district managers (own district) and super admins.
export const adminRegistrations = Router();
adminRegistrations.use(requirePortal);

adminRegistrations.get("/", asyncHandler(async (req, res) => {
  const { rows, total, page, pageSize } = await service.list(req.query, districtScope(req));
  return paginated(res, rows, total, page, pageSize);
}));

// Bulk import from Excel / CSV (before /:id). `event_id` is the event
// chosen in the import window, used by rows that name none themselves.
adminRegistrations.get("/import/template", asyncHandler(async (req, res) =>
  sendWorkbook(res, await applicantTemplate(districtScope(req), optionalEventId(req.query.event_id)), "bajar-peth-applicants-template.xlsx")));

// The admin panel reads the file in the browser and sends its cells as JSON
// (in pieces to /import/chunks when they would not fit in one small
// request); a multipart file upload is still accepted.
adminRegistrations.post("/import/chunks", asyncHandler(async (req, res) =>
  success(res, await stageChunk("applicants", req.user, req.body), 201)));

adminRegistrations.post("/import", uploadSpreadsheet.single("file"), spreadsheetTooLarge, asyncHandler(async (req, res) => {
  const eventId = optionalEventId(req.body?.event_id);
  if (req.file) {
    return success(res, await importApplicants(req.file, req.user, districtScope(req), { eventId, dryRun: req.body?.dry_run === "true" }));
  }
  if (req.is("multipart/form-data")) throw validation([{ field: "file", message: "Choose an Excel or CSV file to import" }]);
  const { source, dryRun, uploadId } = await jsonImportSource("applicants", req.user, req.body);
  const summary = await importApplicants(source, req.user, districtScope(req), { eventId, dryRun });
  if (!dryRun) await discardUpload("applicants", req.user, uploadId);
  return success(res, summary);
}));

adminRegistrations.get("/:id", asyncHandler(async (req, res) =>
  success(res, await service.getById(id(req), districtScope(req), { includeDeleted: req.query.trash === "true" }))));

adminRegistrations.post("/", asyncHandler(async (req, res) =>
  success(res, await service.createByManager(req.body, req.user, districtScope(req)), 201)));

adminRegistrations.patch("/:id", asyncHandler(async (req, res) =>
  success(res, await service.update(id(req), req.body, req.user, districtScope(req)))));

adminRegistrations.delete("/:id", asyncHandler(async (req, res) =>
  success(res, await service.softDelete(id(req), req.user, districtScope(req)))));

adminRegistrations.get("/:id/files/:key", asyncHandler(async (req, res) => {
  if (!/^[a-z][a-z0-9_]{1,39}$/.test(req.params.key)) return res.status(404).json({ error: { code: "NOT_FOUND", message: "File not found" } });
  const file = await service.getFile(id(req), req.params.key, req.user, districtScope(req));
  res.set("Cache-Control", "private, no-store");
  return res.download(file.path, file.name, { headers: { "Content-Type": file.mime } });
}));

adminRegistrations.post("/:id/reveal-aadhaar", requireSuperadmin, asyncHandler(async (req, res) =>
  success(res, await service.revealAadhaar(id(req), req.user))));
