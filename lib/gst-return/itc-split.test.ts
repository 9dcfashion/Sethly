import { describe, expect, it } from "vitest";
import { sampleReturnData } from "./fixtures";
import { buildGstr1, taxTotal } from "./gstr1";
import { buildGstr3b } from "./gstr3b";
import { headsTotal, keptQuantity, reversedQuantity, shareLabel, summariseItcSplit, type ItcSplitData, type ItcSplitItem } from "./itc-split";

const heads = (cgst: number) => ({ igst_paise: 0, cgst_paise: cgst, sgst_paise: cgst, cess_paise: 0 });
const uses = (over: Partial<ItcSplitItem["uses"]> = {}): ItcSplitItem["uses"] => ({
  goods: 0, restaurant: 0, exempt: 0, dishes_keep: 0, dishes_reverse: 0, made_goods: 0, made_dishes: 0, written_off: 0, staff_meal: 0, ...over,
});
const item = (name: string, reverseCgst: number, over: Partial<ItcSplitItem> = {}): ItcSplitItem => ({
  product_id: name, name, unit_code: "PCS", purchased_qty: 0, itc_paise: 0, opening_qty: 0, opening_paise: 0, uses: uses(),
  reverse: heads(reverseCgst), kept_paise: 0, written_off_paise: 0, held_qty: 0, held_paise: 0, ...over,
});

// D30 "Café Mocha & Mart": the figures itc_split returns for December (see 42_itc_split.test.ts).
const d30: ItcSplitData = {
  period: { from: "2026-12-01", to: "2026-12-31" },
  gstin: "37AAAAA0000A1Z5",
  turnover: { total_paise: 8_00_000_00, no_itc_paise: 6_20_000_00, exempt_paise: 0, with_itc_paise: 1_80_000_00, reverse_share: "0.775000" },
  common: { itc: heads(5_850_00), reverse: heads(4_533_75) },
  items: [
    item("Coke", 750_00, { purchased_qty: 480, itc_paise: 4_800_00, uses: uses({ goods: 300, restaurant: 150 }), kept_paise: 3_000_00, held_qty: 30, held_paise: 300_00 }),
    item("Cookies", 24_00, { purchased_qty: 200, itc_paise: 800_00, uses: uses({ goods: 170, written_off: 12 }), written_off_paise: 48_00, held_qty: 18, held_paise: 72_00 }),
    item("Beans", 337_50, { purchased_qty: 20, itc_paise: 900_00, uses: uses({ dishes_reverse: 15, made_goods: 4 }), kept_paise: 180_00, held_qty: 1, held_paise: 45_00 }),
  ],
  lines: [],
};

describe("month-end ITC split (D30)", () => {
  it("adds up to ₹11,290.50 reversed, CGST = SGST, ₹417 held on closing stock", () => {
    const s = summariseItcSplit(d30);
    expect(headsTotal(s.reverse)).toBe(11_290_50);
    expect(s.reverse.cgst_paise).toBe(s.reverse.sgst_paise);
    expect(s.tracedReversePaise).toBe(2_223_00);
    expect(s.commonReversePaise).toBe(9_067_50);
    expect(s.heldPaise).toBe(417_00);
    expect(s.writtenOffPaise).toBe(48_00);
    expect(s.itemsReversed).toBe(3);
    expect(shareLabel(s.reverseShare)).toBe("77.5%");
  });

  it("counts quantities kept and given back", () => {
    expect(keptQuantity(d30.items[0].uses)).toBe(300);
    expect(reversedQuantity(d30.items[0].uses)).toBe(150);
    expect(reversedQuantity(d30.items[2].uses)).toBe(15);
    expect(keptQuantity(d30.items[2].uses)).toBe(4);
  });

  it("is empty without data", () => {
    expect(headsTotal(summariseItcSplit(null).reverse)).toBe(0);
  });

  it("goes into GSTR-3B 4(B)(1) and lowers net ITC; payable = output tax − net ITC", () => {
    const plain = sampleReturnData();
    const before = buildGstr3b(plain, buildGstr1(plain));
    const withSplit = sampleReturnData({ itc_split: d30 });
    const after = buildGstr3b(withSplit, buildGstr1(withSplit));
    expect(taxTotal(after.itc.reversed[0]) - taxTotal(before.itc.reversed[0])).toBe(11_290_50);
    expect(taxTotal(before.itc.net) - taxTotal(after.itc.net)).toBe(11_290_50);
    expect(after.itc.reversed[0].note).toMatch(/ITC split/);
    expect(after.payable).not.toBeNull();
    expect(taxTotal(after.payable!)).toBe(taxTotal(after.outward[0]) - taxTotal(after.itc.net));
  });
});

describe("GSTR-3B 3.1(a) CGST = SGST", () => {
  it("shows equal halves when older bills put an odd paisa on SGST, with a note", () => {
    const base = sampleReturnData();
    const odd = sampleReturnData({
      small: [
        ...base.small,
        { place_of_supply_state: "27", is_inter_state: false, invoice_count: 1, gst_rate: 5, taxable_paise: 257_14, igst_paise: 0, cgst_paise: 6_42, sgst_paise: 6_44, cess_paise: 0 },
      ],
    });
    const b = buildGstr3b(odd, buildGstr1(odd));
    expect(b.outward[0].cgstPaise).toBe(b.outward[0].sgstPaise);
    expect(b.outward[0].note).toMatch(/odd paisa/);
    const plain = buildGstr3b(base, buildGstr1(base));
    expect(b.outward[0].cgstPaise + b.outward[0].sgstPaise - (plain.outward[0].cgstPaise + plain.outward[0].sgstPaise)).toBe(12_86);
  });
});
