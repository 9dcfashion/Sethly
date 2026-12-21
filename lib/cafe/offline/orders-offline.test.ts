import { describe, expect, it } from "vitest";
import { findOfflineOrder, mergeOfflineOrders, orderIdFromPath } from "./queue";
import type { OfflineOrderRef } from "./types";

const ID = "3f0c9a52-1d2e-4b7a-9c1d-0a1b2c3d4e5f";
const t4: OfflineOrderRef = { orderId: ID, orderNo: 12, orderType: "dine_in", tableId: "t4", tableName: "T4", customerName: null };
const riya: OfflineOrderRef = { orderId: "o-riya", orderNo: 13, orderType: "takeaway", tableId: null, tableName: null, customerName: "Riya" };

describe("an order screen opened with no internet (D20, wave 3)", () => {
  it("reads the order id from the address; the board and sub-pages are not an order screen", () => {
    expect(orderIdFromPath(`/app/orders/${ID}`)).toBe(ID);
    expect(orderIdFromPath(`/app/orders/${ID.toUpperCase()}/`)).toBe(ID);
    expect(orderIdFromPath("/app/orders")).toBeNull();
    expect(orderIdFromPath(`/app/orders/${ID}/settle`)).toBeNull();
    expect(orderIdFromPath("/app/orders/new")).toBeNull();
    expect(orderIdFromPath(null)).toBeNull();
  });

  it("the board replaces the saved orders; an order screen adds or refreshes its own", () => {
    expect(mergeOfflineOrders([t4], { list: [riya], replace: true })).toEqual([riya]);
    const renamed = { ...t4, customerName: "Mehta family" };
    expect(mergeOfflineOrders([t4, riya], { list: [renamed], replace: false })).toEqual([renamed, riya]);
    expect(mergeOfflineOrders(undefined, null)).toEqual([]);
    expect(mergeOfflineOrders([riya], undefined)).toEqual([riya]);
  });

  it("finds the order from the saved orders, else from a table that had it, else not at all", () => {
    expect(findOfflineOrder({ orders: [riya], tables: [] }, "o-riya")).toEqual(riya);
    // An older snapshot (no orders saved) still knows the table's running order.
    expect(findOfflineOrder({ tables: [{ id: "t4", name: "T4", area: null, orderId: ID, orderNo: 12 }] }, ID)).toEqual(t4);
    expect(findOfflineOrder({ orders: [riya], tables: [] }, ID)).toBeNull();
    expect(findOfflineOrder(null, ID)).toBeNull();
  });
});
