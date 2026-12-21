import { describe, expect, it } from "vitest";
import { applyRoll, rolledDeviceKey } from "./device-roll";
import type { DeviceRecord } from "./types";

const device: DeviceRecord = {
  outletId: "o1",
  deviceId: "old",
  key: "a".repeat(64),
  name: "Counter tablet",
  prefix: "C1",
  counters: { "2526": 13 },
  reservations: { u1: { number: "C1/2526/00013", fy: "2526", sequence: 13, at: 1 } },
  registeredAt: 1,
};

describe("tablet takes over its new series after the switch to regular GST (D28)", () => {
  it("moves to the successor: new id, derived key, new prefix numbered from the server's next", () => {
    const rolled = applyRoll(device, { device_id: "new", prefix: "INT1", fy: "2526", next: 1 });
    expect(rolled).toMatchObject({ deviceId: "new", key: `${"a".repeat(64)}.r`, prefix: "INT1", counters: { "2526": 1 }, reservations: {}, outletId: "o1", name: "Counter tablet" });
    expect(rolledDeviceKey(device.key)).toBe(rolled.key);
  });

  it("asking again changes nothing", () => {
    const rolled = applyRoll(device, { device_id: "new", prefix: "INT1", fy: "2526", next: 1 });
    expect(applyRoll(rolled, { device_id: "new", prefix: "INT1", fy: "2526", next: 5 })).toBe(rolled);
  });
});
