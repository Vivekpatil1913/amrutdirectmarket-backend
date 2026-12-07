import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { query } from "./pool.js";
import { logger } from "../lib/logger.js";

// Columns the API reads on every events / applicants list. They are created
// by migrations/sql/009_entry_source.sql; this check adds them at startup on
// a database where that migration has not been run yet, so a deployment
// without `npm run db:migrate` cannot fail with "column ... does not exist".
// Idempotent and cheap: information_schema is read first and ALTER TABLE
// (which locks the table) runs only for a column that is really missing.
export const REQUIRED_COLUMNS = [
  { table: "events", column: "is_imported", ddl: "BOOLEAN NOT NULL DEFAULT FALSE" },
  { table: "events", column: "import_batch", ddl: "TEXT NOT NULL DEFAULT ''" },
  { table: "vendor_registrations", column: "is_imported", ddl: "BOOLEAN NOT NULL DEFAULT FALSE" },
  { table: "vendor_registrations", column: "import_batch", ddl: "TEXT NOT NULL DEFAULT ''" },
];

// Tables created the same way, from their migration (written with
// IF NOT EXISTS, so running it again is harmless).
const migration = (name) => readFileSync(fileURLToPath(new URL(`../../migrations/sql/${name}`, import.meta.url)), "utf8");
export const REQUIRED_TABLES = [
  { table: "import_upload_parts", ddl: () => migration("010_import_upload_parts.sql") },
];

export async function ensureSchema(db = { query }) {
  const present = await db.query(
    `SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = ANY($1::text[])`,
    [[...new Set([...REQUIRED_COLUMNS, ...REQUIRED_TABLES].map((c) => c.table))]]
  );
  const have = new Set(present.map((r) => `${r.table_name}.${r.column_name}`));
  const tables = new Set(present.map((r) => r.table_name));
  const added = [];
  for (const c of REQUIRED_COLUMNS) {
    if (have.has(`${c.table}.${c.column}`)) continue;
    // Identifiers come from the constant list above, never from input.
    await db.query(`ALTER TABLE ${c.table} ADD COLUMN IF NOT EXISTS ${c.column} ${c.ddl}`);
    added.push(`${c.table}.${c.column}`);
  }
  for (const t of REQUIRED_TABLES) {
    if (tables.has(t.table)) continue;
    await db.query(t.ddl());
    added.push(t.table);
  }
  if (added.length) {
    logger.warn(`Added missing ${added.join(", ")}; run "npm run db:migrate" to apply all pending migrations`);
  }
  return added;
}
