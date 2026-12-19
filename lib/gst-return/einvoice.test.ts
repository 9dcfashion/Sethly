import { describe, expect, it } from "vitest";
import { buildEinvoice, needsEwayBill, type EinvoiceInput } from "./einvoice";
import { BUYER_KA, SELLER_GSTIN } from "./fixtures";

function input(over: Partial<EinvoiceInput> = {}): EinvoiceInput {
  return {
    kind: "INV",
    number: "A/2627/00002",
    date: "2026-11-09",
    reverseCharge: false,
    placeOfSupply: "29",
    seller: {
      gstin: SELLER_GSTIN,
      legalName: "Crumbs & Co LLP",
      tradeName: "Crumbs Bakery Cafe",
      address: "12 FC Road",
      city: "Pune",
      pincode: "411004",
      stateCode: "27",
      phone: "+919876543210",
      email: "accounts@crumbs.in",
    },
    buyer: {
      gstin: BUYER_KA,
      legalName: "Bengaluru Retail LLP",
      address: "4 MG Road\nBengaluru",
      city: null,
      pincode: "560001",
      stateCode: "29",
    },
    lines: [
      {
        line_no: 1,
        description: "Laptop 14 inch",
        hsn_code: "84713010",
        quantity: 3,
        unit_code: "PCS",
        unit_price_paise: 52_000_00,
        price_includes_tax: false,
        discount_paise: 0,
        taxable_paise: 1_56_000_00,
        gst_rate: 18,
        cess_rate: 0,
        igst_paise: 28_080_00,
        cgst_paise: 0,
        sgst_paise: 0,
        cess_paise: 0,
        total_paise: 1_84_080_00,
      },
    ],
    roundOffPaise: 0,
    totalPaise: 1_84_080_00,
    ...over,
  };
}

describe("buildEinvoice (IRP schema 1.1)", () => {
  it("writes the C06 laptop bill: IGST 18 % on ₹1,56,000 to Andhra/Karnataka, B2B", () => {
    const { json, problems } = buildEinvoice(input());
    expect(problems).toEqual([]);
    expect(json).toMatchObject({
      Version: "1.1",
      TranDtls: { TaxSch: "GST", SupTyp: "B2B", RegRev: "N", IgstOnIntra: "N" },
      DocDtls: { Typ: "INV", No: "A/2627/00002", Dt: "09/11/2026" },
      SellerDtls: { Gstin: SELLER_GSTIN, LglNm: "Crumbs & Co LLP", Pin: 411004, Stcd: "27", Loc: "Pune", Ph: "9876543210" },
      BuyerDtls: { Gstin: BUYER_KA, Pos: "29", Addr1: "4 MG Road", Loc: "Bengaluru", Pin: 560001, Stcd: "29" },
      ValDtls: { AssVal: 156000, IgstVal: 28080, CgstVal: 0, TotInvVal: 184080, RndOffAmt: 0 },
    });
    const items = json.ItemList as Array<Record<string, unknown>>;
    expect(items[0]).toMatchObject({ SlNo: "1", IsServc: "N", HsnCd: "84713010", Qty: 3, Unit: "PCS", UnitPrice: 52000, TotAmt: 156000, Discount: 0, AssAmt: 156000, GstRt: 18, IgstAmt: 28080, TotItemVal: 184080 });
    expect(json.EwbDtls).toBeUndefined();
  });

  it("keeps AssAmt = TotAmt - Discount for an MRP-style price with a discount", () => {
    const { json } = buildEinvoice(
      input({
        placeOfSupply: "27",
        buyer: { ...input().buyer, stateCode: "27", gstin: BUYER_KA },
        lines: [
          {
            line_no: 1,
            description: "Atta 10 kg",
            hsn_code: "1101",
            quantity: 2,
            unit_code: "PAC",
            unit_price_paise: 520_00,
            price_includes_tax: true,
            discount_paise: 80_00,
            taxable_paise: 914_29,
            gst_rate: 5,
            cess_rate: 0,
            igst_paise: 0,
            cgst_paise: 22_85,
            sgst_paise: 22_86,
            cess_paise: 0,
            total_paise: 960_00,
          },
        ],
        totalPaise: 960_00,
      }),
    );
    const item = (json.ItemList as Array<Record<string, number>>)[0];
    expect(item.Discount).toBe(76.19);
    expect(item.TotAmt).toBe(990.48);
    expect(Math.round((item.TotAmt - item.Discount) * 100)).toBe(Math.round(item.AssAmt * 100));
    expect(item.UnitPrice).toBe(495.24);
  });

  it("marks services and leaves out their unit", () => {
    const { json } = buildEinvoice(
      input({ lines: [{ ...input().lines[0], hsn_code: "996331", description: "Team lunch", unit_code: "NOS" }] }),
    );
    const item = (json.ItemList as Array<Record<string, unknown>>)[0];
    expect(item.IsServc).toBe("Y");
    expect(item.Unit).toBeUndefined();
  });

  it("adds the original bill to a credit note", () => {
    const { json } = buildEinvoice(input({ kind: "CRN", number: "ACN/2627/00001", original: { number: "A/2627/00002", date: "2026-11-09" } }));
    expect(json.DocDtls).toMatchObject({ Typ: "CRN", No: "ACN/2627/00001" });
    expect(json.RefDtls).toEqual({ PrecDocDtls: [{ InvNo: "A/2627/00002", InvDt: "09/11/2026" }] });
  });

  it("turns saved transport and ship-to details into EwbDtls and ShipDtls", () => {
    const { json, problems } = buildEinvoice(
      input({
        transport: {
          ship_to_name: "Vijayawada office",
          ship_to_gstin: null,
          ship_to_address: "Plot 9, Auto Nagar",
          ship_to_city: "Vijayawada",
          ship_to_pincode: "520007",
          ship_to_state_code: "37",
          transporter_id: null,
          transporter_name: null,
          transport_mode: "road",
          vehicle_number: "MH12AB1234",
          vehicle_type: "regular",
          distance_km: null,
          transport_doc_number: null,
          transport_doc_date: null,
        },
      }),
    );
    expect(problems).toEqual([]);
    expect(json.ShipDtls).toEqual({ LglNm: "Vijayawada office", Addr1: "Plot 9", Addr2: "Auto Nagar", Loc: "Vijayawada", Pin: 520007, Stcd: "37" });
    expect(json.EwbDtls).toEqual({ Distance: 0, VehNo: "MH12AB1234", VehType: "R", TransMode: "1" });
  });

  it("lists what the IRP would reject", () => {
    const { problems } = buildEinvoice(input({ buyer: { ...input().buyer, pincode: null, address: null }, lines: [{ ...input().lines[0], hsn_code: null }] }));
    expect(problems).toEqual([
      "The buyer's PIN code is missing on the bill.",
      "The buyer's address is missing on the bill.",
      "Line 1 (Laptop 14 inch) has no HSN/SAC code.",
    ]);
  });
});

describe("needsEwayBill", () => {
  it("needs one for goods above ₹50,000 including tax, never for services alone", () => {
    expect(needsEwayBill(50_400_00, ["6104"])).toBe(true);
    expect(needsEwayBill(42_000_00, ["6104"])).toBe(false);
    expect(needsEwayBill(50_000_00, ["6104"])).toBe(false);
    expect(needsEwayBill(2_00_000_00, ["996331"])).toBe(false);
    expect(needsEwayBill(60_000_00, ["6104"], 1_00_000_00)).toBe(false);
  });
});
