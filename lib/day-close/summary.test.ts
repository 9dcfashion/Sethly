import { describe, expect, it } from "vitest";
import {
  cashCheck,
  changesSinceClose,
  formatDayLabel,
  formatTimeIST,
  isRealDate,
  normalizeSummary,
  paymentModeName,
  reportRecipients,
  resolveCloseDate,
} from "./summary";

const fallback = { date: "2026-12-08", outletId: "o-1", outletName: "Koramangala" };

describe("normalizeSummary", () => {
  it("fills every field of an empty or broken snapshot", () => {
    for (const raw of [null, undefined, "nonsense", [], {}]) {
      const s = normalizeSummary(raw, fallback);
      expect(s.date).toBe("2026-12-08");
      expect(s.outlet).toEqual({ id: "o-1", name: "Koramangala" });
      expect(s.sales.bill_count).toBe(0);
      expect(s.payments.modes).toEqual([]);
      expect(s.cash.expected_paise).toBe(0);
      expect(s.voids).toEqual({ count: 0, amount_paise: 0, by_staff: [], items: [] });
      expect(s.orders.running.list).toEqual([]);
      expect(s.top_dishes).toEqual([]);
    }
  });

  it("reads the database JSON, turning numeric strings into numbers", () => {
    const s = normalizeSummary(
      {
        version: 1,
        date: "2026-12-07",
        outlet: { id: "o-2", name: "Indiranagar" },
        sales: { bill_count: 7, total_paise: "135000", average_paise: 19286 },
        payments: { modes: [{ mode: "cash", bills_paise: 52000, collections_paise: 10000, total_paise: 62000, count: 5 }] },
        cash: { expected_paise: 59000, refunds_paise: 3000 },
        voids: {
          count: 1,
          amount_paise: 15000,
          by_staff: [{ user_id: "u-1", name: "Ravi", count: 1, amount_paise: 15000 }],
          items: [{ id: "i-1", name: "Cappuccino", variant_label: "Large", food_type: "veg", quantity: "2.000", amount_paise: 32000, reason: "Spilled", by_name: "Ravi", order_no: 12, happened_at: "2026-12-07T15:00:00Z" }],
        },
        orders: {
          count: 3,
          cancelled: { count: 1, after_kot: 1, list: [{ id: "o", order_no: 4, rejected: true, by_name: "Priya" }] },
          running: { count: 1, list: [{ id: "r", order_no: 9, status: "billed", order_type: "dine_in", table_name: "T4", amount_paise: 6000 }] },
        },
        top_dishes: [{ product_id: "p", name: "Masala chai", food_type: "veg", quantity: 21, total_paise: 62000 }],
      },
      fallback,
    );
    expect(s.date).toBe("2026-12-07");
    expect(s.outlet.name).toBe("Indiranagar");
    expect(s.sales.total_paise).toBe(135000);
    expect(s.payments.modes[0]).toEqual({ mode: "cash", bills_paise: 52000, collections_paise: 10000, advances_paise: 0, total_paise: 62000, count: 5 });
    expect(s.voids.items[0]).toMatchObject({ name: "Cappuccino", variant_label: "Large", quantity: 2, by_name: "Ravi", order_no: 12 });
    expect(s.orders.cancelled.list[0]).toMatchObject({ order_no: 4, rejected: true, reason: null, items_sent: 0 });
    expect(s.orders.running.list[0]).toMatchObject({ status: "billed", table_name: "T4", order_date: "2026-12-08" });
    expect(s.top_dishes[0].quantity).toBe(21);
  });
});

describe("normalizeSummary: bills paid with an advance or a credit note", () => {
  it("keeps them out of the money received and lists them apart, also in an older snapshot", () => {
    const fresh = normalizeSummary(
      {
        payments: {
          modes: [{ mode: "cash", bills_paise: 1700_00, collections_paise: 1000_00, advances_paise: 500_00, total_paise: 3200_00, count: 6 }],
          received_paise: 3200_00,
          settled: [{ mode: "advance", total_paise: 500_00, count: 1 }],
        },
      },
      fallback,
    );
    expect(fresh.payments).toMatchObject({ received_paise: 3200_00, bills_paise: 1700_00, collections_paise: 1000_00, advances_paise: 500_00 });
    expect(fresh.payments.settled).toEqual([{ mode: "advance", total_paise: 500_00, count: 1 }]);

    // A snapshot that still listed a credit note as a mode: moved out, totals without it.
    const old = normalizeSummary(
      {
        payments: {
          modes: [
            { mode: "cash", bills_paise: 1000_00, collections_paise: 0, total_paise: 1000_00, count: 2 },
            { mode: "store_credit", bills_paise: 799_00, collections_paise: 0, total_paise: 799_00, count: 1 },
          ],
          received_paise: 1799_00,
          bills_paise: 1799_00,
        },
      },
      fallback,
    );
    expect(old.payments.modes.map((m) => m.mode)).toEqual(["cash"]);
    expect(old.payments).toMatchObject({ received_paise: 1000_00, bills_paise: 1000_00 });
    expect(old.payments.settled).toEqual([{ mode: "store_credit", total_paise: 799_00, count: 1 }]);
    expect(paymentModeName("advance")).toBe("Advance paid earlier (no money in)");
  });
});

describe("cashCheck", () => {
  it("says whether the drawer is short, over or right", () => {
    expect(cashCheck(59000, null)).toEqual({ status: "pending", differencePaise: 0 });
    expect(cashCheck(59000, 59000)).toEqual({ status: "match", differencePaise: 0 });
    expect(cashCheck(59000, 58000)).toEqual({ status: "short", differencePaise: -1000 });
    expect(cashCheck(59000, 59050)).toEqual({ status: "over", differencePaise: 50 });
    // Refunds can make the expected cash negative.
    expect(cashCheck(-3000, 0)).toEqual({ status: "over", differencePaise: 3000 });
  });
});

describe("changesSinceClose", () => {
  const day = (raw: Record<string, unknown>) => normalizeSummary(raw, fallback);
  const atClose = day({
    sales: { bill_count: 7, total_paise: 135000 },
    cash: { expected_paise: 59000 },
    discounts: { count: 2, amount_paise: 3000 },
    voids: { count: 1 },
    comps: { count: 1 },
    cancelled_bills: { count: 1 },
  });

  it("is empty while nothing changed after closing", () => {
    expect(changesSinceClose(atClose, atClose)).toEqual([]);
  });

  it("lists what differs: a bill made after closing, a later void, a bill cancelled the next day", () => {
    const now = day({
      sales: { bill_count: 7, total_paise: 138000 },
      cash: { expected_paise: 62000 },
      discounts: { count: 2, amount_paise: 3000 },
      voids: { count: 2 },
      comps: { count: 1 },
      cancelled_bills: { count: 2 },
    });
    expect(changesSinceClose(atClose, now).map((c) => [c.key, c.atClose, c.now, c.money])).toEqual([
      ["sales", 135000, 138000, true],
      ["cash", 59000, 62000, true],
      ["voids", 1, 2, false],
      ["cancelled_bills", 1, 2, false],
    ]);
  });
});

describe("the date in the URL", () => {
  it("accepts real dates up to today, and means today otherwise", () => {
    expect(isRealDate("2026-12-08")).toBe(true);
    expect(isRealDate("2026-02-30")).toBe(false);
    expect(isRealDate("08/12/2026")).toBe(false);
    expect(resolveCloseDate("2026-12-07", "2026-12-08")).toBe("2026-12-07");
    expect(resolveCloseDate("2026-12-09", "2026-12-08")).toBe("2026-12-08");
    expect(resolveCloseDate("2026-13-01", "2026-12-08")).toBe("2026-12-08");
    expect(resolveCloseDate(undefined, "2026-12-08")).toBe("2026-12-08");
    expect(resolveCloseDate(" 2025-04-01 ", "2026-12-08")).toBe("2025-04-01");
  });
});

describe("labels", () => {
  it("writes the day and the IST time plainly", () => {
    expect(formatDayLabel("2026-12-08")).toMatch(/^Tue,? 8 Dec,? 2026$/);
    expect(formatDayLabel("not a date")).toBe("not a date");
    expect(formatTimeIST("2026-12-08T18:02:00Z")).toMatch(/^11:32\s?pm$/);
    expect(formatTimeIST(null)).toBe("");
    expect(formatTimeIST("garbage")).toBe("");
  });
});

describe("reportRecipients", () => {
  it("uses the business email and an Indian mobile number, when the channel is on", () => {
    const on = { notify_email_enabled: true, notify_whatsapp_enabled: true };
    expect(reportRecipients({ ...on, email: " Owner@BrewBun.in ", phone: "98765 43210" })).toEqual({
      email: "owner@brewbun.in",
      whatsapp: "+919876543210",
    });
    expect(reportRecipients({ ...on, email: null, phone: "022 2345 6789" })).toEqual({ email: null, whatsapp: null });
    expect(
      reportRecipients({ email: "a@b.in", phone: "+91 98765 43210", notify_email_enabled: false, notify_whatsapp_enabled: false }),
    ).toEqual({ email: null, whatsapp: null });
  });

  it("sends the WhatsApp report to the number for reports when one is saved", () => {
    const on = { notify_email_enabled: true, notify_whatsapp_enabled: true, email: null };
    expect(reportRecipients({ ...on, phone: "98765 43210", report_whatsapp: "+919876500001" }).whatsapp).toBe("+919876500001");
    expect(reportRecipients({ ...on, phone: "022 2345 6789", report_whatsapp: "+919876500001" }).whatsapp).toBe("+919876500001");
    expect(reportRecipients({ ...on, phone: "98765 43210", report_whatsapp: null }).whatsapp).toBe("+919876543210");
    expect(reportRecipients({ ...on, notify_whatsapp_enabled: false, phone: null, report_whatsapp: "+919876500001" }).whatsapp).toBeNull();
  });

  it("names payment modes in plain English", () => {
    expect(paymentModeName("upi")).toBe("UPI");
    expect(paymentModeName("bank_transfer")).toBe("Bank transfer");
    // Gift vouchers (specialist trades) are named too, as no money in.
    expect(paymentModeName("voucher")).toBe("Gift voucher (no money in)");
    expect(paymentModeName("lottery")).toBe("lottery");
  });
});
