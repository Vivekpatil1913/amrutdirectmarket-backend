import test from "node:test";
import assert from "node:assert/strict";
import { ensureSchema, REQUIRED_COLUMNS, REQUIRED_TABLES } from "./ensureSchema.js";

// A stand-in for the pool: answers the information_schema read with the
// given columns and records every other statement.
function fakeDb(existing) {
  const statements = [];
  return {
    statements,
    async query(sql) {
      if (/information_schema/.test(sql)) {
        return existing.map((k) => {
          const [table_name, column_name] = k.split(".");
          return { table_name, column_name };
        });
      }
      statements.push(sql);
      return [];
    },
  };
}

test("ensureSchema adds every missing entry-source column", async () => {
  const db = fakeDb([]);
  const added = await ensureSchema(db);
  assert.deepEqual(added, [...REQUIRED_COLUMNS.map((c) => `${c.table}.${c.column}`), "import_upload_parts"]);
  assert.ok(db.statements.some((s) => s.includes("CREATE TABLE IF NOT EXISTS import_upload_parts")));
  assert.ok(db.statements.includes("ALTER TABLE events ADD COLUMN IF NOT EXISTS is_imported BOOLEAN NOT NULL DEFAULT FALSE"));
  assert.ok(db.statements.includes("ALTER TABLE vendor_registrations ADD COLUMN IF NOT EXISTS is_imported BOOLEAN NOT NULL DEFAULT FALSE"));
});

test("ensureSchema changes nothing when the columns exist", async () => {
  const db = fakeDb([...REQUIRED_COLUMNS.map((c) => `${c.table}.${c.column}`), ...REQUIRED_TABLES.map((t) => `${t.table}.id`)]);
  assert.deepEqual(await ensureSchema(db), []);
  assert.equal(db.statements.length, 0);
});

test("ensureSchema adds only the column that is missing", async () => {
  const db = fakeDb([...REQUIRED_COLUMNS.map((c) => `${c.table}.${c.column}`), "import_upload_parts.id"].filter((k) => k !== "vendor_registrations.is_imported"));
  assert.deepEqual(await ensureSchema(db), ["vendor_registrations.is_imported"]);
  assert.equal(db.statements.length, 1);
});
