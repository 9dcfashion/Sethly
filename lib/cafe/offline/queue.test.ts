import { describe, expect, it } from "vitest";
import {
  addLine,
  cleanDeviceLabel,
  dueKots,
  isFinalError,
  kotWhere,
  linesTotal,
  needsLook,
  newOfflineKot,
  offlineKotHtml,
  offlineLabel,
  prunable,
  retryDelayMs,
  stepLine,
  syncPayload,
} from "./queue";
import type { OfflineKot, OfflineKotLine } from "./types";

const line = (over: Partial<OfflineKotLine> = {}): OfflineKotLine => ({
  productId: "wrap",
  name: "Paneer wrap",
  quantity: 1,
  modifierIds: [],
  modifierNames: [],
  note: null,
  pricePaise: 180_00,
  clientUuid: `l-${Math.random()}`,
  ...over,
});

function kot(over: Partial<OfflineKot> = {}, seq = 3): OfflineKot {
  return {
    ...newOfflineKot({
      id: `k${seq}`,
      outletId: "o1",
      deviceLabel: "T1",
      seq,
      now: Date.UTC(2026, 11, 20, 7, 35),
      printed: true,
      draft: {
        orderType: "takeaway",
        tableId: null,
        tableName: null,
        orderId: null,
        orderNo: null,
        customerName: "Token 58",
        note: null,
        lines: [line(), line({ productId: "coffee", name: "Cold coffee", pricePaise: 230_00 })],
        paid: { mode: "cash", amountPaise: 410_00 },
        takenBy: "Priya",
      },
    }),
    ...over,
  };
}

describe("offline café KOTs (D20)", () => {
  it("numbers per tablet and sends what the server needs", () => {
    expect(offlineLabel("K1", 453)).toBe("K1-453");
    expect(cleanDeviceLabel(" k-2 ")).toBe("K2");
    expect(cleanDeviceLabel("")).toBeNull();
    const k = kot();
    expect(k).toMatchObject({ label: "T1-3", status: "pending", attempts: 0, result: null });
    const p = syncPayload(k);
    expect(p).toMatchObject({ client_uuid: "k3", outlet_id: "o1", order_type: "takeaway", offline_label: "T1-3", printed: true, taken_at: "2026-12-20T07:35:00.000Z" });
    expect(p.items.map((i) => [i.product_id, i.quantity])).toEqual([
      ["wrap", 1],
      ["coffee", 1],
    ]);
    expect(linesTotal(k.lines)).toBe(410_00);
  });

  it("sends the oldest first, waits longer after each failure, and stops on answers that will not change", () => {
    const a = kot({ takenAt: 2000 }, 2);
    const b = kot({ takenAt: 1000 }, 1);
    const c = kot({ takenAt: 500, nextAttemptAt: 9_999_999 }, 4);
    const d = kot({ status: "synced" }, 5);
    expect(dueKots([a, b, c, d], 5000).map((k) => k.id)).toEqual(["k1", "k2"]);
    expect(retryDelayMs(1)).toBe(5000);
    expect(retryDelayMs(2)).toBe(15000);
    expect(retryDelayMs(20)).toBe(300000);
    expect(isFinalError("Not allowed")).toBe(true);
    expect(isFinalError("None of these dishes are on the menu any more")).toBe(true);
    expect(isFinalError("Could not reach the server")).toBe(false);
  });

  it("lists what needs a look: notes from the server, money taken offline, failures", () => {
    const synced = kot({ status: "synced", paid: null, result: { orderId: "x", orderNo: 15, kotNo: 40, notes: [] } });
    expect(needsLook(synced)).toBe(false);
    expect(needsLook({ ...synced, result: { ...synced.result!, notes: ["Table T4 had an order from another device"] } })).toBe(true);
    expect(needsLook({ ...synced, paid: { mode: "upi", amountPaise: 220_00 } })).toBe(true);
    expect(needsLook({ ...synced, paid: { mode: "upi", amountPaise: 220_00 }, doneAt: 1 })).toBe(false);
    expect(needsLook(kot({ status: "failed" }))).toBe(true);
    expect(needsLook(kot())).toBe(false);
    expect(prunable(synced, synced.takenAt + 25 * 3600_000)).toBe(true);
    expect(prunable(synced, synced.takenAt + 3600_000)).toBe(false);
  });

  it("builds the draft: the same plain dish adds up, a dish with add-ons is its own line", () => {
    let lines = addLine([], line({ clientUuid: "a" }));
    lines = addLine(lines, line({ clientUuid: "b" }));
    expect(lines).toHaveLength(1);
    expect(lines[0].quantity).toBe(2);
    lines = addLine(lines, line({ clientUuid: "c", modifierIds: ["cheese"], modifierNames: ["Extra cheese"] }));
    expect(lines).toHaveLength(2);
    lines = stepLine(lines, "a", -2);
    expect(lines.map((l) => l.clientUuid)).toEqual(["c"]);
  });

  it("prints the slip with the tablet's number and no prices", () => {
    const html = offlineKotHtml(kot({ orderType: "dine_in", tableName: "T4", orderNo: 12, lines: [line({ note: "No onion <b>", modifierNames: ["Extra cheese"] })] }), "Kettle & Co.");
    expect(html).toContain("OFFLINE KOT T1-3");
    expect(html).toContain("Table T4");
    expect(html).toContain("Kettle &amp; Co. · Order #12");
    expect(html).toContain("No onion &lt;b&gt;");
    expect(html).toContain("+ Extra cheese");
    expect(html).not.toContain("₹");
    expect(kotWhere({ orderType: "takeaway", tableName: null, customerName: "Riya", orderNo: null })).toBe("Takeaway · Riya");
    expect(kotWhere({ orderType: "dine_in", tableName: "Table 9", customerName: null, orderNo: null })).toBe("Table 9");
  });
});
