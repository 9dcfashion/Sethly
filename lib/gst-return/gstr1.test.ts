import { describe, expect, it } from "vitest";
import { BUYER_KA, BUYER_MH, SELLER_GSTIN, sampleReturnData } from "./fixtures";
import { buildGstr1, sumTax } from "./gstr1";
import { buildGstr3b } from "./gstr3b";
import { buildGstr1Json, gstr1Filename } from "./json";
import { periodFromKey } from "./period";

const NOV = periodFromKey("2026-11")!;

describe("buildGstr1", () => {
  const g = buildGstr1(sampleReturnData());

  it("puts bills to a GSTIN in B2B (4A) with taxed rates only and the printed bill value", () => {
    expect(g.b2b.map((i) => i.number)).toEqual(["A/2627/00001", "A/2627/00002"]);
    const [mh, ka] = g.b2b;
    expect(mh).toMatchObject({ ctin: BUYER_MH, pos: "27", interState: false, valuePaise: 12_300_00 });
    // The bread on the bill (nil) goes to Table 8, not B2B.
    expect(mh.rates).toEqual([{ rate: 18, taxablePaise: 10_000_00, igstPaise: 0, cgstPaise: 900_00, sgstPaise: 900_00, cessPaise: 0 }]);
    expect(ka).toMatchObject({ ctin: BUYER_KA, pos: "29", interState: true });
    expect(ka.rates[0]).toMatchObject({ rate: 18, taxablePaise: 50_000_00, igstPaise: 9_000_00 });
  });

  it("puts the inter-state B2C bill above ₹1 lakh in B2CL (5)", () => {
    expect(g.b2cl).toHaveLength(1);
    expect(g.b2cl[0]).toMatchObject({ number: "A/2627/00003", pos: "24", valuePaise: 1_26_000_00 });
  });

  it("totals B2C small (7) by place of supply and rate, net of the credit note on a counter sale", () => {
    expect(g.b2cs).toEqual([
      { pos: "24", interState: true, rate: 5, taxablePaise: 47_619_05, igstPaise: 2_380_95, cgstPaise: 0, sgstPaise: 0, cessPaise: 0 },
      { pos: "27", interState: false, rate: 5, taxablePaise: 1_99_047_62, igstPaise: 0, cgstPaise: 4_976_19, sgstPaise: 4_976_19, cessPaise: 0 },
      { pos: "27", interState: false, rate: 40, taxablePaise: 30_000_00, igstPaise: 0, cgstPaise: 6_000_00, sgstPaise: 6_000_00, cessPaise: 0 },
    ]);
  });

  it("reports nil-rated goods in Table 8 by registered / unregistered and inter / intra-state", () => {
    const byType = Object.fromEntries(g.nil.map((r) => [r.supplyType, r.nilPaise]));
    expect(byType).toEqual({ INTRB2B: 0, INTRAB2B: 500_00, INTRB2C: 0, INTRAB2C: 38_000_00 });
  });

  it("puts the credit note to the registered buyer in CDNR (9B) with the bill's place of supply", () => {
    expect(g.cdnr).toHaveLength(1);
    expect(g.cdnr[0]).toMatchObject({ number: "ACN/2627/00001", ctin: BUYER_MH, pos: "27", valuePaise: 1_180_00, invoiceNumber: "A/2627/00001" });
    expect(g.cdnur).toEqual([]);
  });

  it("builds the HSN summary (12) split B2B / B2C, trimmed to the business's 4 digits (services keep their 6-digit SAC), services in NA with qty 0", () => {
    expect(g.hsnB2b).toEqual([
      expect.objectContaining({ num: 1, hsn: "1905", uqc: "KGS", rate: 0, quantity: 12.5, taxablePaise: 500_00 }),
      expect.objectContaining({ num: 2, hsn: "1905", uqc: "PCS", rate: 18, quantity: 300, taxablePaise: 59_000_00, igstPaise: 9_000_00, cgstPaise: 810_00, sgstPaise: 810_00 }),
    ]);
    const services = g.hsnB2c.find((h) => h.hsn === "996331");
    expect(services).toMatchObject({ uqc: "NA", quantity: 0, rate: 5, taxablePaise: 2_00_000_00 });
    expect(g.hsnB2c.find((h) => h.hsn === "2202")).toMatchObject({ uqc: "BTL", quantity: 300, rate: 40 });
  });

  it("counts every number of each series in documents issued (13), cancelled bills included", () => {
    expect(g.docs).toEqual([
      expect.objectContaining({ docNum: 1, series: "A", from: "A/2627/00001", to: "A/2627/00008", total: 8, cancelled: 1, netIssued: 7, missing: 0 }),
      expect.objectContaining({ docNum: 5, series: "ACN", from: "ACN/2627/00001", to: "ACN/2627/00002", total: 2, cancelled: 0, netIssued: 2 }),
    ]);
    expect(g.warnings).toEqual([]);
  });

  it("counts numbers missing from a series as cancelled and warns", () => {
    const data = sampleReturnData();
    data.docs[0] = { ...data.docs[0], count: 8, max_seq: 10, last_number: "A/2627/00010" };
    const out = buildGstr1(data);
    expect(out.docs[0]).toMatchObject({ total: 10, cancelled: 3, netIssued: 7, missing: 2 });
    expect(out.warnings.map((w) => w.code)).toContain("series_gap");
  });

  it("flags a bad buyer GSTIN, missing HSN and outlets the user cannot see", () => {
    const data = sampleReturnData({ outlets_missing: 1 });
    data.big[0] = { ...data.big[0], customer_gstin: "27AABCU9603R1ZX" };
    data.counts = { ...data.counts, lines_without_hsn: 2 };
    const codes = buildGstr1(data).warnings.map((w) => w.code);
    expect(codes).toEqual(expect.arrayContaining(["outlets_missing", "b2b_gstin_invalid", "hsn_missing"]));
    expect(codes[0]).toBe("outlets_missing");
  });

  it("routes a credit note on a B2C-large bill to CDNUR as B2CL", () => {
    const data = sampleReturnData();
    data.notes.push({
      ...data.notes[0],
      id: "cn-3",
      credit_note_number: "ACN/2627/00003",
      invoice_section: "b2cl",
      customer_gstin: null,
      place_of_supply_state: "24",
      is_inter_state: true,
      total_paise: 10_500_00,
      rates: [{ gst_rate: 5, taxable_paise: 10_000_00, igst_paise: 500_00, cgst_paise: 0, sgst_paise: 0, cess_paise: 0 }],
    });
    const out = buildGstr1(data);
    expect(out.cdnur).toHaveLength(1);
    expect(out.cdnur[0]).toMatchObject({ pos: "24", valuePaise: 10_500_00, ctin: null });
  });

  it("groups advances (11A / 11B) by place of supply and rate", () => {
    const data = sampleReturnData({
      advances: [
        { kind: "received", place_of_supply_state: "27", is_inter_state: false, gst_rate: 5, advance_paise: 10_000_00, igst_paise: 0, cgst_paise: 250_00, sgst_paise: 250_00, cess_paise: 0 },
        { kind: "received", place_of_supply_state: "27", is_inter_state: false, gst_rate: 5, advance_paise: 2_000_00, igst_paise: 0, cgst_paise: 50_00, sgst_paise: 50_00, cess_paise: 0 },
        { kind: "adjusted", place_of_supply_state: "27", is_inter_state: false, gst_rate: 5, advance_paise: 4_000_00, igst_paise: 0, cgst_paise: 100_00, sgst_paise: 100_00, cess_paise: 0 },
      ],
    });
    const out = buildGstr1(data);
    expect(out.advancesReceived).toEqual([
      { pos: "27", interState: false, rates: [{ rate: 5, taxablePaise: 12_000_00, igstPaise: 0, cgstPaise: 300_00, sgstPaise: 300_00, cessPaise: 0 }] },
    ]);
    expect(out.advancesAdjusted[0].rates[0].taxablePaise).toBe(4_000_00);
  });
});

describe("buildGstr1Json", () => {
  const json = buildGstr1Json(buildGstr1(sampleReturnData()), NOV);

  it("uses the portal's header fields and leaves out empty sections", () => {
    expect(json.gstin).toBe(SELLER_GSTIN);
    expect(json.fp).toBe("112026");
    expect(Object.keys(json).sort()).toEqual(["b2b", "b2cl", "b2cs", "cdnr", "doc_issue", "fp", "gstin", "hash", "hsn", "nil", "version"]);
    expect(gstr1Filename(SELLER_GSTIN, NOV)).toBe(`GSTR1_${SELLER_GSTIN}_112026.json`);
  });

  it("writes B2B per buyer GSTIN with DD-MM-YYYY dates, rupee amounts and the right tax fields", () => {
    const mh = json.b2b!.find((c) => c.ctin === BUYER_MH)!;
    expect(mh.inv[0]).toEqual({
      inum: "A/2627/00001",
      idt: "05-11-2026",
      val: 12300,
      pos: "27",
      rchrg: "N",
      inv_typ: "R",
      itms: [{ num: 1, itm_det: { rt: 18, txval: 10000, camt: 900, samt: 900, csamt: 0 } }],
    });
    const ka = json.b2b!.find((c) => c.ctin === BUYER_KA)!;
    expect(ka.inv[0].itms[0].itm_det).toEqual({ rt: 18, txval: 50000, iamt: 9000, csamt: 0 });
  });

  it("writes B2CL by place of supply and B2CS with type OE", () => {
    expect(json.b2cl).toEqual([
      { pos: "24", inv: [{ inum: "A/2627/00003", idt: "12-11-2026", val: 126000, itms: [{ num: 1, itm_det: { rt: 5, txval: 120000, iamt: 6000, csamt: 0 } }] }] },
    ]);
    expect(json.b2cs![0]).toEqual({ sply_ty: "INTER", rt: 5, typ: "OE", pos: "24", txval: 47619.05, iamt: 2380.95, csamt: 0 });
    expect(json.b2cs![1]).toEqual({ sply_ty: "INTRA", rt: 5, typ: "OE", pos: "27", txval: 199047.62, camt: 4976.19, samt: 4976.19, csamt: 0 });
  });

  it("writes credit notes, nil supplies, HSN and documents issued", () => {
    expect(json.cdnr).toEqual([
      {
        ctin: BUYER_MH,
        nt: [{ ntty: "C", nt_num: "ACN/2627/00001", nt_dt: "20-11-2026", pos: "27", rchrg: "N", inv_typ: "R", val: 1180, itms: [{ num: 1, itm_det: { rt: 18, txval: 1000, camt: 90, samt: 90, csamt: 0 } }] }],
      },
    ]);
    expect(json.nil!.inv).toEqual([
      { sply_ty: "INTRB2B", expt_amt: 0, nil_amt: 0, ngsup_amt: 0 },
      { sply_ty: "INTRAB2B", expt_amt: 0, nil_amt: 500, ngsup_amt: 0 },
      { sply_ty: "INTRB2C", expt_amt: 0, nil_amt: 0, ngsup_amt: 0 },
      { sply_ty: "INTRAB2C", expt_amt: 0, nil_amt: 38000, ngsup_amt: 0 },
    ]);
    const services = json.hsn.hsn_b2c.find((h) => h.hsn_sc === "996331")!;
    expect(services).toMatchObject({ uqc: "NA", qty: 0, rt: 5, txval: 200000, camt: 5000, samt: 5000 });
    expect(Object.keys(services)).toEqual(["num", "hsn_sc", "desc", "user_desc", "uqc", "qty", "rt", "txval", "iamt", "camt", "samt", "csamt"]);
    expect(json.doc_issue.doc_det).toEqual([
      { doc_num: 1, docs: [{ num: 1, from: "A/2627/00001", to: "A/2627/00008", totnum: 8, cancel: 1, net_issue: 7 }] },
      { doc_num: 5, docs: [{ num: 1, from: "ACN/2627/00001", to: "ACN/2627/00002", totnum: 2, cancel: 0, net_issue: 2 }] },
    ]);
  });

  it("always has hsn and doc_issue, even in a month with no sales", () => {
    const empty = sampleReturnData({ big: [], small: [], notes: [], hsn: [], docs: [] });
    const out = buildGstr1Json(buildGstr1(empty), NOV);
    expect(out).toEqual({ gstin: SELLER_GSTIN, fp: "112026", version: "GST3.2.2", hash: "hash", hsn: { hsn_b2b: [], hsn_b2c: [] }, doc_issue: { doc_det: [] } });
  });
});

describe("buildGstr3b", () => {
  const data = sampleReturnData();
  const g = buildGstr1(data);
  const b = buildGstr3b(data, g);

  it("3.1(a): every taxed sale minus credit notes; 3.1(c): nil-rated", () => {
    const a = b.outward.find((r) => r.key === "3.1a")!;
    expect(a).toMatchObject({ taxablePaise: 4_55_666_67, igstPaise: 17_380_95, cgstPaise: 11_786_19, sgstPaise: 11_786_19, cessPaise: 0 });
    // The same totals as the GSTR-1 tables.
    const fromTables = sumTax([...g.b2b.flatMap((i) => i.rates), ...g.b2cl.flatMap((i) => i.rates), ...g.b2cs]);
    expect(a.taxablePaise).toBe(fromTables.taxablePaise - 1_000_00);
    expect(b.outward.find((r) => r.key === "3.1c")!.taxablePaise).toBe(38_500_00);
  });

  it("3.2: inter-state supplies to unregistered buyers by state", () => {
    expect(b.interStateUnregistered).toEqual([{ pos: "24", taxablePaise: 1_67_619_05, igstPaise: 8_380_95 }]);
  });

  it("4: ITC from purchases, all eligible until purchase lines carry a flag (and says so)", () => {
    expect(b.itc.available.find((r) => r.key === "4A5")).toMatchObject({ igstPaise: 1_800_00, cgstPaise: 2_000_00, sgstPaise: 2_000_00 });
    expect(b.itc.net).toMatchObject({ igstPaise: 1_800_00, cgstPaise: 2_000_00 });
    expect(b.itc.reversed[0].note).toMatch(/treated as eligible/);
    expect(b.inwardNoTax).toEqual({ interPaise: 0, intraPaise: 12_000_00, hidden: false });
  });

  it("reverses ineligible ITC in 4(B)(1) when the flag exists", () => {
    const d = sampleReturnData();
    d.purchases = { ...d.purchases!, itc_flag_present: true, ineligible: { igst_paise: 0, cgst_paise: 500_00, sgst_paise: 500_00, cess_paise: 0 } };
    const out = buildGstr3b(d, buildGstr1(d));
    expect(out.itc.reversed[0]).toMatchObject({ cgstPaise: 500_00, sgstPaise: 500_00 });
    expect(out.itc.reversed[0].note).toBeUndefined();
    expect(out.itc.net).toMatchObject({ cgstPaise: 1_500_00, sgstPaise: 1_500_00 });
  });

  it("takes suppliers' credit notes for goods returned off the month's ITC, and says what is still waiting", () => {
    const d = sampleReturnData();
    const tax = (cgst: number) => ({ igst_paise: 0, cgst_paise: cgst, sgst_paise: cgst, cess_paise: 0 });
    d.purchases = {
      ...d.purchases!,
      itc_flag_present: true,
      ineligible: tax(500_00),
      supplier_credit_notes: { count: 2, credit_notes: tax(300_00), credit_notes_ineligible: tax(100_00), waiting_count: 1, waiting_tax_paise: 76_20 },
    };
    const out = buildGstr3b(d, buildGstr1(d));
    const a5 = out.itc.available.find((r) => r.key === "4A5")!;
    expect(a5).toMatchObject({ igstPaise: 1_800_00, cgstPaise: 1_700_00, sgstPaise: 1_700_00 });
    expect(a5.note).toMatch(/Less 2 supplier credit notes for goods returned/);
    expect(a5.note).toMatch(/1 return is still waiting for the supplier's credit note/);
    expect(out.itc.reversed[0]).toMatchObject({ cgstPaise: 400_00, sgstPaise: 400_00 });
    expect(out.itc.net).toMatchObject({ igstPaise: 1_800_00, cgstPaise: 1_300_00, sgstPaise: 1_300_00 });
  });

  it("hides ITC for a role that cannot see purchases", () => {
    const d = sampleReturnData({ purchases: null });
    expect(buildGstr3b(d, buildGstr1(d)).itc.hidden).toBe(true);
  });

  it("splits turnover into restaurant service (SAC 9963) and goods for Rule 42", () => {
    expect(b.turnover.restaurantPaise).toBe(2_00_000_00);
    expect(b.turnover.goodsAndOtherPaise).toBe(9_000_00 + 50_000_00 + 500_00 + 1_66_666_67 + 38_000_00 + 30_000_00);
  });
});
