import crypto from "crypto";
import { z } from "zod";
import { query, queryOne } from "../db/pool.js";
import { AppError, parseOrThrow, validation } from "./errors.js";
import { IMPORT_MAX_ROWS, gridFromSegments } from "./spreadsheet.js";

// Bulk imports sent as JSON. The admin panel reads the Excel / CSV file in
// the browser and sends its cells as segments ([{ row, col, cells }]): in
// the import request itself when they are few, or first in pieces of a few
// KB each to POST .../import/chunks (the site's firewall refuses request
// bodies over 8 KB), which are kept here under an upload id until the
// import request names it. The rows then go through exactly the same
// checks as an uploaded file.

export const MAX_COLUMNS = 200;
const MAX_CELL = 10000; // characters in one piece of a cell
const MAX_PARTS = 2000; // pieces in one upload
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
const KEEP = "1 day";

const cell = z.union([z.string().max(MAX_CELL), z.number(), z.boolean(), z.null()]);
const segment = z.object({
  row: z.number().int().min(1).max(1048576),
  col: z.number().int().min(0).max(MAX_COLUMNS - 1).default(0),
  cells: z.array(cell).min(1).max(MAX_COLUMNS),
}).refine((s) => s.col + s.cells.length <= MAX_COLUMNS, { message: `A sheet can have at most ${MAX_COLUMNS} columns`, path: ["cells"] });
const segments = z.array(segment).min(1, "The file has no rows").max((IMPORT_MAX_ROWS + 10) * 4);
const uploadId = z.string().uuid("Upload not found");

const chunkSchema = z.object({ upload_id: uploadId.optional(), segments });
const importSchema = z.object({
  upload_id: uploadId.optional(),
  rows: segments.optional(),
  file_name: z.string().trim().max(255).optional(),
  dry_run: z.union([z.boolean(), z.enum(["true", "false"])]).optional(),
});

const uploadNotFound = () => new AppError("IMPORT_UPLOAD_NOT_FOUND",
  "The file sent for import has expired or was already imported. Choose the file again.", 404,
  [{ field: "file", message: "Choose the file again" }]);

// Stores one piece of an upload; the first piece (no upload_id) starts one.
export async function stageChunk(kind, user, body) {
  const data = parseOrThrow(chunkSchema, body);
  let id = data.upload_id;
  if (!id) {
    id = crypto.randomUUID();
    await query(`DELETE FROM import_upload_parts WHERE created_at < NOW() - INTERVAL '${KEEP}'`);
  } else {
    const used = await queryOne(
      `SELECT COUNT(*)::int AS parts, COALESCE(SUM(octet_length(segments::text)), 0)::bigint AS bytes
         FROM import_upload_parts
        WHERE upload_id = $1 AND kind = $2 AND user_id = $3 AND created_at > NOW() - INTERVAL '${KEEP}'`,
      [id, kind, user.id]
    );
    if (!used.parts) throw uploadNotFound();
    if (used.parts >= MAX_PARTS || Number(used.bytes) > MAX_UPLOAD_BYTES) {
      throw validation([{ field: "file", message: `A file can hold at most ${IMPORT_MAX_ROWS} rows; split it into smaller files` }]);
    }
  }
  await query(
    "INSERT INTO import_upload_parts (upload_id, kind, user_id, segments) VALUES ($1, $2, $3, $4::jsonb)",
    [id, kind, user.id, JSON.stringify(data.segments)]
  );
  return { upload_id: id };
}

async function stagedSegments(kind, user, id) {
  const parts = await query(
    `SELECT segments FROM import_upload_parts
      WHERE upload_id = $1 AND kind = $2 AND user_id = $3 AND created_at > NOW() - INTERVAL '${KEEP}'
      ORDER BY id`,
    [id, kind, user.id]
  );
  if (!parts.length) throw uploadNotFound();
  return parts.flatMap((p) => p.segments);
}

// An import request sent as JSON → the source the import functions read,
// plus its options. `rows` carries the segments inline; `upload_id` names
// pieces sent before.
export async function jsonImportSource(kind, user, body) {
  const data = parseOrThrow(importSchema, body ?? {});
  if (!data.upload_id && !data.rows) {
    throw validation([{ field: "file", message: "Choose an Excel or CSV file to import" }]);
  }
  const segs = data.upload_id ? await stagedSegments(kind, user, data.upload_id) : data.rows;
  return {
    source: { grid: gridFromSegments(segs), fileName: data.file_name || "uploaded file" },
    dryRun: data.dry_run === true || data.dry_run === "true",
    uploadId: data.upload_id ?? null,
  };
}

// Drops an upload once it has been imported for real.
export async function discardUpload(kind, user, id) {
  if (id) await query("DELETE FROM import_upload_parts WHERE upload_id = $1 AND kind = $2 AND user_id = $3", [id, kind, user.id]);
}
