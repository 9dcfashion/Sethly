import { describe, expect, it } from "vitest";
import type { KotRow, OrderItemRow } from "@/lib/restaurant/types";
import {
  openBillNo,
  canEditItems,
  groupOrderItems,
  isOrderLevelVoid,
  isUnsent,
  lineValue,
  mergeableLine,
  modifierText,
  newItemStatus,
  orderTotals,
  readyItemIds,
} from "./order-lines";

let seq = 0;
function item(over: Partial<OrderItemRow> = {}): OrderItemRow {
  seq += 1;
  return {
    id: over.id ?? `i${seq}`,
    order_id: "o1",
    business_id: "b1",
    outlet_id: "out1",
    product_id: "p-tea",
    name: "Masala Chai",
    variant_label: null,
    unit_price_paise: 3000,
    price_includes_tax: true,
    gst_rate: 5,
    cess_rate: 0,
    hsn_code: "996331",
    unit_code: "NOS",
    quantity: 1,
    modifiers: [],
    note: null,
    station_id: null,
    status: "new",
    kot_id: null,
    bill_no: 1,
    is_comp: false,
    comp_reason: null,
    void_reason: null,
    voided_by: null,
    voided_at: null,
    sent_at: null,
    ready_at: null,
    served_at: null,
    client_uuid: null,
    created_by: null,
    created_at: `2026-12-08T10:00:${String(seq % 60).padStart(2, "0")}.000Z`,
    updated_at: "2026-12-08T10:00:00.000Z",
    ...over,
  };
}

function kot(id: string, no: number): KotRow {
  return { id, business_id: "b1", outlet_id: "out1", order_id: "o1", kot_date: "2026-12-08", kot_no: no, created_by: null, created_at: `2026-12-08T10:0${no}:00.000Z`, printed_at: null };
}

const BUSINESS = { gst_scheme: "regular" as const, round_off_enabled: false };
const ORDER = { status: "open" as const, discount: null, service_charge_percent: 0 };

describe("item states", () => {
  it("knows which lines can still change and what new lines become", () => {
    expect(isUnsent({ status: "new" })).toBe(true);
    expect(isUnsent({ status: "pending" })).toBe(true);
    expect(isUnsent({ status: "sent" })).toBe(false);
    expect(newItemStatus("pending")).toBe("pending");
    expect(newItemStatus("open")).toBe("new");
    expect(canEditItems("open")).toBe(true);
    expect(canEditItems("pending")).toBe(true);
    expect(canEditItems("billed")).toBe(false);
    expect(canEditItems("settled")).toBe(false);
  });

  it("tells a single void from one caused by cancelling the order", () => {
    expect(isOrderLevelVoid({ status: "void", void_reason: "Order cancelled: guest left" })).toBe(true);
    expect(isOrderLevelVoid({ status: "void", void_reason: "Order rejected: kitchen closed" })).toBe(true);
    expect(isOrderLevelVoid({ status: "void", void_reason: "Spilled" })).toBe(false);
    expect(isOrderLevelVoid({ status: "sent", void_reason: null })).toBe(false);
  });
});

describe("groupOrderItems", () => {
  it("splits unsent lines from sent ones grouped by KOT, oldest KOT first", () => {
    const k1 = kot("k1", 1);
    const k2 = kot("k2", 2);
    const items = [
      item({ id: "a", status: "sent", kot_id: "k2" }),
      item({ id: "b", status: "ready", kot_id: "k1" }),
      item({ id: "c", status: "new" }),
      item({ id: "d", status: "void", kot_id: "k1", void_reason: "Wrong dish" }),
      item({ id: "e", status: "served", kot_id: "k-gone" }),
      item({ id: "f", status: "void", kot_id: null, void_reason: "Order cancelled: left" }),
    ];
    const grouped = groupOrderItems(items, [k1, k2]);
    expect(grouped.unsent.map((i) => i.id)).toEqual(["c"]);
    expect(grouped.kots.map((g) => [g.kot?.kot_no ?? null, g.items.map((i) => i.id)])).toEqual([
      [null, ["e"]],
      [1, ["b", "d"]],
      [2, ["a"]],
    ]);
    expect(grouped.dropped.map((i) => i.id)).toEqual(["f"]);
    expect(grouped.voidCount).toBe(1);
  });

  it("does not count items voided by a cancelled order as single voids", () => {
    const grouped = groupOrderItems([item({ status: "void", kot_id: "k1", void_reason: "Order cancelled: guest left" })], [kot("k1", 1)]);
    expect(grouped.voidCount).toBe(0);
    expect(grouped.kots).toHaveLength(1);
  });

  it("keeps shelf goods apart: never under a KOT, never waiting for the kitchen", () => {
    const grouped = groupOrderItems(
      [
        item({ id: "dish", status: "sent", kot_id: "k1" }),
        item({ id: "bread", status: "served", is_shelf: true }),
        item({ id: "gone", status: "void", is_shelf: true }),
      ],
      [kot("k1", 1)],
    );
    expect(grouped.shelf.map((i) => i.id)).toEqual(["bread"]);
    expect(grouped.kots.flatMap((g) => g.items.map((i) => i.id))).toEqual(["dish"]);
    expect(grouped.unsent).toEqual([]);
    expect(grouped.dropped).toEqual([]);
  });
});

describe("mergeableLine", () => {
  it("adds a repeat tap to the plain unsent line of the same dish", () => {
    const plain = item({ id: "plain" });
    const items = [
      item({ id: "sent", status: "sent", kot_id: "k1" }),
      item({ id: "noted", note: "no sugar" }),
      item({ id: "addon", modifiers: [{ modifier_id: "m", group_id: "g", name: "Ginger", price_paise: 500 }] }),
      item({ id: "free", is_comp: true }),
      item({ id: "bill2", bill_no: 2 }),
      plain,
    ];
    expect(mergeableLine(items, "p-tea", "open")?.id).toBe("plain");
    expect(mergeableLine(items, "p-coffee", "open")).toBeNull();
    expect(mergeableLine([item({ id: "p", status: "pending" })], "p-tea", "pending")?.id).toBe("p");
    expect(mergeableLine([item({ id: "p", status: "pending" })], "p-tea", "open")).toBeNull();
  });
});

describe("totals", () => {
  it("prices a line with its add-ons", () => {
    const withAddons = item({ quantity: 2, modifiers: [{ modifier_id: "m", group_id: "g", name: "Ginger", price_paise: 500 }, { modifier_id: "n", group_id: "g", name: "Less sugar", price_paise: 0 }] });
    expect(lineValue(withAddons)).toBe(7000);
    expect(lineValue(withAddons, 3)).toBe(10500);
    expect(modifierText(withAddons)).toBe("Ginger, Less sugar");
  });

  it("matches the bill engine, leaves out cancelled lines and uses quantities being changed", () => {
    const items = [item({ id: "x", quantity: 2 }), item({ status: "void", kot_id: "k", void_reason: "x" }), item({ is_comp: true, status: "sent", kot_id: "k" })];
    const totals = orderTotals(items, ORDER, BUSINESS);
    expect(totals.totalPaise).toBe(6000);
    expect(totals.itemCount).toBe(2);
    expect(totals.bill?.compCount).toBe(1);
    expect(orderTotals(items, ORDER, BUSINESS, { x: 3 }).totalPaise).toBe(9000);
  });

  it("previews the total of an order waiting to be accepted", () => {
    const items = [item({ status: "pending" }), item({ status: "pending", quantity: 2 })];
    expect(orderTotals(items, { ...ORDER, status: "pending" }, BUSINESS).totalPaise).toBe(9000);
    expect(orderTotals([], ORDER, BUSINESS)).toMatchObject({ totalPaise: 0, itemCount: 0 });
  });

  it("lists ready lines", () => {
    expect(readyItemIds([item({ id: "r", status: "ready" }), item({ status: "served" })])).toEqual(["r"]);
  });
});

describe("openBillNo: the bill new lines go on", () => {
  const item = (bill_no: number, status: OrderItemRow["status"] = "sent") => ({ bill_no, status });
  const bill = (bill_no: number, paid: boolean) => ({ bill_no, invoice_id: paid ? "inv-" + bill_no : null });

  it("is bill 1 until bill 1 is paid", () => {
    expect(openBillNo([item(1)], [])).toBe(1);
    expect(openBillNo([item(1), item(2)], [bill(2, true)])).toBe(1);
  });

  it("after bill 1 is paid: the lowest open bill with lines (case D05: family A paid, family B still eating)", () => {
    expect(openBillNo([item(1), item(2), item(3)], [bill(1, true)])).toBe(2);
    expect(openBillNo([item(1), item(2, "void"), item(3)], [bill(1, true)])).toBe(3);
  });

  it("else the next free bill number, never past 20", () => {
    expect(openBillNo([item(1), item(2)], [bill(1, true), bill(2, true)])).toBe(3);
    expect(openBillNo([item(20)], [bill(1, true), bill(20, true)])).toBe(20);
  });
});
