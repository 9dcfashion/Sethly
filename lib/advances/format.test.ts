import { describe, expect, it } from "vitest";
import {
  describeChanges,
  dueLabel,
  historyText,
  fromIstInput,
  istClock,
  itemLine,
  itemsSummary,
  nextStep,
  orderShareText,
  productionGroups,
  refundReference,
  reservationVisible,
  statusLabel,
  toIstInput,
  voucherShareText,
  type ChangeSnapshot,
} from "./format";
import type { AdvanceListRow } from "./types";

// 19 Dec 2026, 10:00 am IST
const NOW = new Date("2026-12-19T10:00:00+05:30").getTime();

describe("times in IST", () => {
  it("labels today, tomorrow and later days", () => {
    expect(dueLabel("2026-12-19T19:00:00+05:30", NOW)).toBe("Today, 7:00 pm");
    expect(dueLabel("2026-12-20T10:30:00+05:30", NOW)).toBe("Tomorrow, 10:30 am");
    expect(dueLabel("2026-12-18T18:00:00+05:30", NOW)).toBe("Yesterday, 6:00 pm");
    expect(dueLabel("2026-12-26T12:00:00+05:30", NOW)).toBe("Sat 26 Dec, 12:00 pm");
    expect(istClock("2026-12-19T18:30:00Z")).toBe("12:00 am");
  });

  it("round-trips the datetime-local input as IST", () => {
    expect(toIstInput("2026-12-20T13:30:00Z")).toBe("2026-12-20T19:00");
    expect(fromIstInput("2026-12-20T19:00")).toBe("2026-12-20T19:00:00+05:30");
    expect(fromIstInput("")).toBeNull();
    expect(fromIstInput("20/12/2026")).toBeNull();
  });

  it("shows a reservation from three hours before until the booking ends", () => {
    const due = "2026-12-19T13:00:00+05:30";
    expect(reservationVisible(due, null, NOW)).toBe(true);
    expect(reservationVisible("2026-12-19T20:00:00+05:30", null, NOW)).toBe(false);
    expect(reservationVisible("2026-12-19T07:00:00+05:30", null, NOW)).toBe(false); // ended at 9:00
    expect(reservationVisible("2026-12-19T07:00:00+05:30", "2026-12-19T11:00:00+05:30", NOW)).toBe(true);
  });
});

describe("statuses", () => {
  it("speaks the language of each kind of order", () => {
    expect(statusLabel("pending", "preorder").label).toBe("To make");
    expect(statusLabel("delivered", "preorder", "delivery").label).toBe("Delivered");
    expect(statusLabel("delivered", "preorder", "pickup").label).toBe("Picked up");
    expect(statusLabel("pending", "booking").label).toBe("Booked");
    expect(statusLabel("ready", "booking").label).toBe("Seated");
    expect(nextStep("pending")?.status).toBe("in_production");
    expect(nextStep("in_production")?.status).toBe("ready");
    expect(nextStep("ready")).toBeNull();
  });
});

describe("item text", () => {
  it("weights read as words, counts as ×", () => {
    expect(itemLine({ description: "Chocolate truffle cake", quantity: "1.5", unit_code: "KGS" })).toBe("1.5 kg Chocolate truffle cake");
    expect(itemLine({ description: "Candles", quantity: 2, unit_code: "PCS" })).toBe("2 × Candles");
    expect(itemLine({ description: "Lunch package", quantity: 1, unit_code: "NOS" })).toBe("Lunch package");
    expect(itemsSummary([1, 2, 3, 4].map((n) => ({ description: `Item ${n}`, quantity: 1, unit_code: "PCS" })), 2)).toBe("Item 1, Item 2, +2 more");
  });
});

function row(over: Partial<AdvanceListRow>): AdvanceListRow {
  return {
    id: Math.random().toString(36),
    order_no: 1,
    kind: "preorder",
    status: "pending",
    customer_name: "X",
    customer_phone: null,
    due_at: "2026-12-19T19:00:00+05:30",
    ends_at: null,
    party_size: null,
    fulfilment: "pickup",
    estimate_paise: 0,
    note: null,
    photo_path: null,
    items: [{ description: "Cake", quantity: 1, unit_code: "PCS", note: null }],
    tables: [],
    money: { receivedPaise: 0, refundedPaise: 0, usedPaise: 0, keptPaise: 0, availablePaise: 0 },
    ...over,
  };
}

describe("productionGroups", () => {
  it("late, today and tomorrow, earliest first; closed orders and empty bookings left out", () => {
    const groups = productionGroups(
      [
        row({ order_no: 3, due_at: "2026-12-19T19:00:00+05:30" }),
        row({ order_no: 2, due_at: "2026-12-19T11:00:00+05:30" }),
        row({ order_no: 4, due_at: "2026-12-20T09:00:00+05:30" }),
        row({ order_no: 1, due_at: "2026-12-18T17:00:00+05:30" }),
        row({ order_no: 5, due_at: "2026-12-19T12:00:00+05:30", status: "delivered" }),
        row({ order_no: 6, due_at: "2026-12-19T13:00:00+05:30", kind: "booking", items: [] }),
        row({ order_no: 7, due_at: "2026-12-22T13:00:00+05:30" }),
      ],
      NOW,
    );
    expect(groups.map((g) => [g.key, g.rows.map((r) => r.order_no)])).toEqual([
      ["late", [1]],
      ["today", [2, 3]],
      ["tomorrow", [4]],
    ]);
    expect(groups[1].title).toBe("Today · Sat 19 Dec");
  });
});

describe("describeChanges", () => {
  const before: ChangeSnapshot = {
    customer_name: "Riya",
    customer_phone: "+919876543210",
    due_at: "2026-12-20T19:00:00+05:30",
    ends_at: null,
    party_size: null,
    fulfilment: "pickup",
    delivery_address: null,
    note: null,
    photo_path: "b/x/a.jpg",
    estimate_paise: 2400_00,
    items: [{ description: "Cake", quantity: "1.5", unit_code: "KGS", unit_price_paise: 1600_00, note: "Happy 30th" }],
    tables: [],
  };

  it("C18 mid-week change: weight, decoration, photo and total in one line", () => {
    const after: ChangeSnapshot = {
      ...before,
      photo_path: "b/x/b.jpg",
      fulfilment: "delivery",
      delivery_address: "12 MG Road",
      estimate_paise: 2760_00,
      items: [
        { ...before.items[0], quantity: "1.6" },
        { description: "Chocolate decoration", quantity: 1, unit_code: "PCS", unit_price_paise: 200_00, note: null },
      ],
    };
    expect(describeChanges(before, after)).toBe(
      "Pickup → Home delivery; address changed; new photo; Cake 1.5 kg → 1.6 kg; added Chocolate decoration; total ₹2,400.00 → ₹2,760.00",
    );
  });

  it("says so when nothing changed", () => {
    expect(describeChanges(before, { ...before })).toBe("Saved with no changes");
  });
});

describe("messages", () => {
  it("order confirmation shows advance and balance", () => {
    const text = orderShareText({
      businessName: "Sweet Bakes",
      kind: "preorder",
      orderNo: 12,
      dueAt: "2026-12-20T19:00:00+05:30",
      items: [{ description: "Chocolate truffle cake", quantity: "1.5", unit_code: "KGS" }],
      estimatePaise: 2400_00,
      advancePaise: 1000_00,
    });
    expect(text).toContain("Order #12, ready Sun 20 Dec, 7:00 pm");
    expect(text).toContain("Advance paid: ₹1,000.00");
    expect(text).toContain("Balance to pay: ₹1,400.00");
  });

  it("booking confirmation names the tables", () => {
    const text = orderShareText({
      businessName: "Cafe",
      kind: "booking",
      orderNo: 3,
      dueAt: "2026-12-20T13:00:00+05:30",
      items: [],
      partySize: 25,
      tables: ["T7", "T8"],
      estimatePaise: 0,
      advancePaise: 5000_00,
    });
    expect(text.split("\n")).toEqual(["Your table is booked at Cafe.", "Booking #3: Sun 20 Dec, 1:00 pm, 25 guests", "Table: T7, T8", "Advance paid: ₹5,000.00"]);
  });

  it("voucher message", () => {
    expect(voucherShareText({ businessName: "Bakes", kind: "refund", voucherNumber: "RF/2627/00001", amountPaise: 500_00, orderNo: 4 })).toBe(
      "Your advance is refunded by Bakes.\nRefund RF/2627/00001: ₹500.00 for order #4",
    );
  });
});

describe("historyText", () => {
  it("shows the payment mode in words", () => {
    expect(historyText("Advance ₹1,00,000.00 by bank_transfer (RV/2627/00001)")).toBe("Advance ₹1,00,000.00 by Bank transfer (RV/2627/00001)");
    expect(historyText("Billed on A/2627/00001. Refunded ₹1,050.00 by upi")).toBe("Billed on A/2627/00001. Refunded ₹1,050.00 by UPI");
    expect(historyText("Order taken by phone")).toBe("Order taken by phone");
    expect(historyText("Refunded ₹1,050.00 by cash after the upi refund failed (RF/2627/00001)")).toBe("Refunded ₹1,050.00 by Cash after the UPI refund failed (RF/2627/00001)");
  });
});

describe("refundReference (D16: refund back to the card the advance came on)", () => {
  const v = (kind: string, mode: string, reference: string | null, voucher_number: string) => ({ kind, mode, reference, voucher_number });
  it("names the card's last 4 digits and its receipt", () => {
    const vouchers = [v("receipt", "card", "1234", "RV/2627/00001"), v("receipt", "cash", null, "RV/2627/00003")];
    expect(refundReference(vouchers, "card")).toBe("••1234, the card of RV/2627/00001");
  });
  it("keeps a UPI reference as typed", () => {
    expect(refundReference([v("receipt", "upi", "harish@okaxis", "RV/2627/00002")], "upi")).toBe("harish@okaxis, the UPI of RV/2627/00002");
  });
  it("is null for cash, or when no receipt of that mode has a reference", () => {
    expect(refundReference([v("receipt", "card", "1234", "RV/1")], "cash")).toBeNull();
    expect(refundReference([v("receipt", "card", " ", "RV/1"), v("refund", "card", "9999", "RF/1")], "card")).toBeNull();
  });
});
