import { describe, expect, it } from "vitest";
import { sampleReturnData } from "./fixtures";
import { buildGstr1 } from "./gstr1";
import { buildGstr3b } from "./gstr3b";
import { GST_TABLES, getGstTable, headline, tableCsv, tableSheet, tableView } from "./tables";
import { buildXlsx, columnLetter, crc32, escapeXml, safeSheetName, zipStore } from "./xlsx";

/** Reads a stored ZIP back (checks every CRC) so the test sees exactly what Excel would. */
function unzip(bytes: Uint8Array): Map<string, string> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const files = new Map<string, string>();
  const end = bytes.length - 22;
  expect(view.getUint32(end, true)).toBe(0x06054b50);
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  for (let i = 0; i < count; i++) {
    expect(view.getUint32(at, true)).toBe(0x02014b50);
    const crc = view.getUint32(at + 16, true);
    const size = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const localOffset = view.getUint32(at + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength));
    expect(view.getUint32(localOffset, true)).toBe(0x04034b50);
    const dataStart = localOffset + 30 + view.getUint16(localOffset + 26, true);
    const data = bytes.subarray(dataStart, dataStart + size);
    expect(crc32(data)).toBe(crc);
    files.set(name, new TextDecoder().decode(data));
    at += 46 + nameLength;
  }
  return files;
}

describe("xlsx writer", () => {
  it("computes the standard CRC-32", () => {
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
  });

  it("names columns and sheets the way Excel accepts", () => {
    expect([0, 25, 26, 51, 701, 702].map(columnLetter)).toEqual(["A", "Z", "AA", "AZ", "ZZ", "AAA"]);
    const used = new Set<string>();
    expect(safeSheetName("hsn(b2b)", used)).toBe("hsn(b2b)");
    expect(safeSheetName("A/B: totals?", used)).toBe("A-B- totals-");
    expect(safeSheetName("HSN(B2B)", used)).toBe("HSN(B2B) (2)");
    expect(safeSheetName("x".repeat(40), used)).toHaveLength(31);
  });

  it("escapes text and drops characters XML cannot hold", () => {
    expect(escapeXml(`A & B <"C">\u0001`)).toBe("A &amp; B &lt;&quot;C&quot;&gt;");
  });

  it("writes a valid ZIP with every part of a workbook", () => {
    const bytes = buildXlsx([
      { name: "b2b", headers: ["Name", "Amount (Rs)"], rows: [["Acme & Sons", 1234.5], ["Rao", "-20.00"]], kinds: ["text", "money"] },
      { name: "docs", headers: ["From"], rows: [["A/2627/00001"]] },
    ]);
    const files = unzip(bytes);
    expect([...files.keys()]).toEqual([
      "[Content_Types].xml",
      "_rels/.rels",
      "xl/workbook.xml",
      "xl/_rels/workbook.xml.rels",
      "xl/styles.xml",
      "xl/worksheets/sheet1.xml",
      "xl/worksheets/sheet2.xml",
    ]);
    expect(files.get("xl/workbook.xml")).toContain('<sheet name="b2b" sheetId="1" r:id="rId1"/>');
    const sheet = files.get("xl/worksheets/sheet1.xml")!;
    expect(sheet).toContain('<c r="A2" t="inlineStr"><is><t xml:space="preserve">Acme &amp; Sons</t></is></c>');
    expect(sheet).toContain('<c r="B2" s="2"><v>1234.5</v></c>');
    expect(sheet).toContain('<c r="B3" s="2"><v>-20</v></c>');
    expect(sheet).toContain('state="frozen"');
    expect(files.get("[Content_Types].xml")).toContain("/xl/worksheets/sheet2.xml");
  });

  it("refuses an empty workbook and handles an empty ZIP", () => {
    expect(() => buildXlsx([])).toThrow();
    expect(zipStore([])).toHaveLength(22);
  });
});

describe("pack tables", () => {
  const data = sampleReturnData();
  const g = buildGstr1(data);
  const b = buildGstr3b(data, g);

  it("define every GSTR-1 table plus the 3B summary, each with a sheet name", () => {
    expect(GST_TABLES.map((t) => t.table)).toEqual(["4A", "5", "7", "8", "9B", "9B", "9A", "10", "11A", "11B", "12", "12", "13", "14", "3B"]);
    expect(new Set(GST_TABLES.map((t) => t.sheet)).size).toBe(GST_TABLES.length);
  });

  it("show B2B one row per rate with totals, and the same numbers in the CSV", () => {
    const t = getGstTable("b2b")!;
    const view = tableView(t, g, b);
    expect(view.count).toBe(2);
    expect(view.rows[0].slice(0, 4)).toEqual([g.b2b[0].ctin, "Acme Foods Pvt Ltd", "A/2627/00001", "05/11/2026"]);
    expect(view.totals).not.toBeNull();
    const csv = tableCsv(t, g, b);
    expect(csv.headers).toContain("Taxable value (Rs)");
    expect(csv.rows[0]).toContain("10000.00");
  });

  it("turn a table into a sheet with rupee numbers", () => {
    const sheet = tableSheet(getGstTable("b2cs")!, g, b);
    expect(sheet.name).toBe("b2cs");
    expect(sheet.rows[0]).toEqual(["OE", "Gujarat (24)", "Inter-state", 5, 47619.05, 2380.95, 0, 0, 0]);
    expect(sheet.kinds).toEqual(["text", "text", "text", "number", "money", "money", "money", "money", "money"]);
  });

  it("put the 3B summary, ITC and the Rule 42 split in one sheet", () => {
    const rows = getGstTable("gstr3b")!.rows(g, b);
    expect(rows.map((r) => r.section)).toEqual(expect.arrayContaining(["3.1", "3.1.1", "3.2", "4(A)", "4(B)", "4(C)", "5", "Rule 42"]));
    expect(headline(g, b)).toMatchObject({ taxablePaise: 4_55_666_67, b2bCount: 2, creditNoteCount: 1 });
  });

  it("build a workbook with every table", () => {
    const bytes = buildXlsx(GST_TABLES.map((t) => tableSheet(t, g, b)));
    const files = unzip(bytes);
    expect([...files.keys()].filter((k) => k.startsWith("xl/worksheets/"))).toHaveLength(GST_TABLES.length);
  });
});
