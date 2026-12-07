import { Router } from "express";
import { districtScope, requireModerator, requirePortal } from "../../middleware/auth.js";
import { asyncHandler, paginated, parseOrThrow, success, validation } from "../../lib/errors.js";
import { idParam } from "../../lib/validators.js";
import * as service from "./events.service.js";
import { eventTemplate, importEvents } from "./events.import.js";
import { sendWorkbook, spreadsheetTooLarge, uploadSpreadsheet } from "../../lib/spreadsheet.js";
import { discardUpload, jsonImportSource, stageChunk } from "../../lib/importUploads.js";

// District managers manage their own district's events, divisional managers
// their division's and super admins every district's. The scope is applied inside the service on every query.
const router = Router();
router.use(requirePortal);
const id = (req) => parseOrThrow(idParam, req.params.id);

router.get("/", asyncHandler(async (req, res) => {
  const { rows, total, page, pageSize } = await service.list(req.query, districtScope(req));
  return paginated(res, rows, total, page, pageSize);
}));

// Bulk import from Excel / CSV (before /:id). The sample template lists the
// districts the user may import into.
router.get("/import/template", asyncHandler(async (req, res) =>
  sendWorkbook(res, await eventTemplate(districtScope(req)), "bajar-peth-events-template.xlsx")));

// The admin panel reads the file in the browser and sends its cells as JSON
// (in pieces to /import/chunks when they would not fit in one small
// request); a multipart file upload is still accepted.
router.post("/import/chunks", asyncHandler(async (req, res) =>
  success(res, await stageChunk("events", req.user, req.body), 201)));

router.post("/import", uploadSpreadsheet.single("file"), spreadsheetTooLarge, asyncHandler(async (req, res) => {
  if (req.file) {
    return success(res, await importEvents(req.file, req.user, districtScope(req), { dryRun: req.body?.dry_run === "true" }));
  }
  if (req.is("multipart/form-data")) throw validation([{ field: "file", message: "Choose an Excel or CSV file to import" }]);
  const { source, dryRun, uploadId } = await jsonImportSource("events", req.user, req.body);
  const summary = await importEvents(source, req.user, districtScope(req), { dryRun });
  if (!dryRun) await discardUpload("events", req.user, uploadId);
  return success(res, summary);
}));

router.get("/:id", asyncHandler(async (req, res) =>
  success(res, await service.getById(id(req), districtScope(req), { includeDeleted: req.query.trash === "true" }))));

router.post("/", asyncHandler(async (req, res) =>
  success(res, await service.create(req.body, req.user, districtScope(req)), 201)));

router.put("/:id", asyncHandler(async (req, res) =>
  success(res, await service.update(id(req), req.body, req.user, districtScope(req)))));

// Approval of a district manager's event, within the reviewer's scope.
router.post("/:id/review", requireModerator, asyncHandler(async (req, res) =>
  success(res, await service.review(id(req), req.body, req.user, districtScope(req)))));

router.delete("/:id", asyncHandler(async (req, res) =>
  success(res, await service.softDelete(id(req), req.user, districtScope(req)))));

router.post("/:id/restore", asyncHandler(async (req, res) =>
  success(res, await service.restore(id(req), req.user, districtScope(req)))));

export default router;
