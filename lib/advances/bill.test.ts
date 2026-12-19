import { describe, expect, it } from "vitest";
import { gstinCheckChar } from "@/lib/gst";
import { saleInputSchema } from "@/lib/validation/sales";
import { billLines, buildBillSale, checkBalance, planBill, SERVICE_PLACE_REASON } from "./bill";

const KA_GSTIN = `29AAACA1234A1Z${gstinCheckChar("29AAACA1234A1Z")}`;

const ctx = {
  business: { gst_scheme: "regular" as const, gstin: "27AAPFU0939F1ZV", round_off_enabled: true },
  outlet: { gstin: null, state_code: "27" },
};

const cake = {
  line_no: 1,
  product_id: null,
  description: "Custom cake chocolate truffle",
  hsn_code: "1905",
  quantity: "1.500",
  unit_code: "KGS",
  unit_price_paise: 1600_00,
  price_includes_tax: true,
  gst_rate: "5.00",
};

const order = {
  kind: "preorder" as const,
  order_no: 12,
  outlet_id: "8f6f4d3e-0000-4000-8000-000000000001",
  customer_id: null,
  customer_name: "Riya",
  customer_phone: "+919876543210",
  customer_gstin: null,
  customer_address: null,
  supply_kind: "goods" as const,
};

describe("C18: billing the cake at its final weight", () => {
  it("1.6 kg × ₹1,600 = ₹2,560; ₹1,000 advance first, ₹1,560 by UPI", () => {
    const lines = billLines([cake], [{ line_no: 1, quantity: "1.6", unit_price_paise: 1600_00 }]);
    expect(lines[0].quantity).toBe("1.6");
    const plan = planBill(ctx, order, lines, 1000_00);
    expect(plan.totals.totalPaise).toBe(2560_00);
    expect(plan.totals.taxablePaise).toBe(2438_10);
    expect(plan.totals.cgstPaise + plan.totals.sgstPaise).toBe(121_90);
    expect(plan.advancePaise).toBe(1000_00);
    expect(plan.balancePaise).toBe(1560_00);
    expect(plan.interState).toBe(false);

    const sale = buildBillSale({
      plan,
      order,
      lines,
      clientUuid: "8f6f4d3e-0000-4000-8000-0000000000aa",
      advanceReference: "RV/2627/00001",
      balancePayments: [{ mode: "upi", amount_paise: 1560_00, reference: null }],
      notifyWhatsapp: false,
    });
    expect(sale.payments).toEqual([
      { mode: "advance", amount_paise: 1000_00, reference: "RV/2627/00001" },
      { mode: "upi", amount_paise: 1560_00, reference: null },
    ]);
    expect(sale.notes).toBe("Pre-order #12");
    // The sale passes the same validation the POS uses.
    const parsed = saleInputSchema.safeParse(sale);
    expect(parsed.success).toBe(true);
  });

  it("an extra line added at billing (delivery charge) is billed with the cake", () => {
    const lines = billLines([cake], [], [
      { product_id: null, description: "Home delivery", hsn_code: null, quantity: "1", unit_code: "PCS", unit_price_paise: 100_00, price_includes_tax: true, gst_rate: 5 },
    ]);
    expect(planBill(ctx, order, lines, 0).totals.totalPaise).toBe(2500_00);
  });
});

describe("C14: services to an out-of-state company stay CGST + SGST", () => {
  it("keeps the place of supply at the outlet with a reason", () => {
    const lines = billLines(
      [{ ...cake, description: "Team lunch package", quantity: "28", unit_code: "NOS", unit_price_paise: 650_00, price_includes_tax: false }],
      [],
    );
    const plan = planBill(ctx, { supply_kind: "service", customer_gstin: KA_GSTIN }, lines, 5000_00);
    expect(plan.supplyType).toBe("b2b");
    expect(plan.placeOfSupply).toBe("27");
    expect(plan.interState).toBe(false);
    expect(plan.overrideReason).toBe(SERVICE_PLACE_REASON);
    expect(plan.totals.totalPaise).toBe(19110_00);
    expect(plan.balancePaise).toBe(14110_00);
  });

  it("goods to an out-of-state company are IGST", () => {
    const plan = planBill(ctx, { supply_kind: "goods", customer_gstin: KA_GSTIN }, billLines([cake], []), 0);
    expect(plan.interState).toBe(true);
    expect(plan.totals.igstPaise).toBeGreaterThan(0);
  });
});

describe("checkBalance", () => {
  it("payments must cover exactly the balance", () => {
    expect(checkBalance(1560_00, [{ amount_paise: 1560_00 }])).toBeNull();
    expect(checkBalance(0, [])).toBeNull();
    expect(checkBalance(1560_00, [{ amount_paise: 1000_00 }])).toBe("₹560.00 still to collect");
    expect(checkBalance(1560_00, [{ amount_paise: 2000_00 }])).toBe("₹440.00 more than the balance");
  });
});
