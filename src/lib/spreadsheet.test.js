import test from "node:test";
import assert from "node:assert/strict";
import * as XLSX from "xlsx";
import { digitText, headerKey, looseKey, normalizeText, parseBool, parseDate, readSheet } from "./spreadsheet.js";

test("dates: DD-MM-YYYY, DD/MM/YYYY, YYYY-MM-DD and Excel day numbers; impossible dates refused", () => {
  assert.equal(parseDate("25-12-2026"), "2026-12-25");
  assert.equal(parseDate("5/1/2027"), "2027-01-05");
  assert.equal(parseDate("05.01.2027"), "2027-01-05");
  assert.equal(parseDate("2026-12-25"), "2026-12-25");
  assert.equal(parseDate("2026/12/25"), "2026-12-25");
  assert.equal(parseDate("46381"), "2026-12-25");
  for (const bad of ["31-02-2026", "2026-13-01", "12/25", "tomorrow", "", "00-01-2026"]) assert.equal(parseDate(bad), "", bad);
});

test("digits: spaces and hyphens stripped; scientific notation that lost digits refused", () => {
  assert.deepEqual(digitText("2345 6789 0124"), { value: "234567890124" });
  assert.deepEqual(digitText("98220-12345"), { value: "9822012345" });
  assert.deepEqual(digitText("2.34567890124E+11"), { value: "234567890124" });
  assert.deepEqual(digitText("2.34568E+11"), { error: true });
  assert.deepEqual(digitText("9.82201E+09"), { error: true });
});

test("loose matching of headers and values", () => {
  assert.equal(headerKey("Event Name (Marathi) *"), "eventnamemarathi");
  assert.equal(looseKey(" EWS / Reserved "), looseKey("ews-reserved"));
  assert.equal(looseKey("Handicrafts & Art"), looseKey("handicrafts art"));
  assert.equal(normalizeText("  Pune   Peth "), "pune peth");
  assert.equal(parseBool("Yes", false), true);
  assert.equal(parseBool("closed", true), false);
  assert.equal(parseBool("", true), true);
  assert.equal(parseBool("maybe", true), null);
});

test("readSheet: number cells keep every digit, date cells are read without a time-zone shift, .xls works", () => {
  const ws = XLSX.utils.aoa_to_sheet([["Aadhaar Number *", "Mobile", "From Date"], [234567890124, 9822012345, 46381], ["", "", ""], [" x ", "", ""]]);
  ws.C2.z = "dd-mm-yyyy";
  const cols = [{ key: "aadhaar", header: "Aadhaar Number" }, { key: "phone", header: "Mobile" }, { key: "date", header: "From Date" }];
  for (const bookType of ["xlsx", "xls"]) {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Sheet1");
    const buf = XLSX.write(wb, { type: "buffer", bookType: bookType === "xls" ? "biff8" : "xlsx" });
    const { rows } = readSheet(buf, `f.${bookType}`, cols);
    assert.deepEqual(rows, [
      { row: 2, values: { aadhaar: "234567890124", phone: "9822012345", date: "2026-12-25" } },
      { row: 4, values: { aadhaar: "x", phone: "", date: "" } },
    ], bookType);
  }
  assert.throws(() => readSheet(Buffer.from("not a sheet at all"), "f.xlsx", cols), /could not be read|headings/);
});
