/**
 * Wave 3 controls (item 3): an offline bill records who made it and on which device, so a late
 * bill synced on someone else's login is not taken as theirs.
 */
import { describe, expect, it } from "vitest";
import { offlineAttribution } from "@/lib/controls/offline-attribution";
import { DEVICE_ID, fixtureContext, fixtureDevice, fixtureSale, fixtureSeller, OUTLET_ID, uuidOf } from "./fixtures";
import { createMemoryRepo } from "./memory";
import { approveBackdatedBill, billedByOf, isOwnBill, ownerAcceptBackdatedBill } from "./queue";
import { submitSale } from "./sale";

const VICKY = fixtureSeller().userId;
const OWNER = "66666666-6666-4666-8666-666666666666";

async function tillWithOneBill() {
  const repo = createMemoryRepo(() => 1000);
  repo.devices.set(OUTLET_ID, fixtureDevice());
  const deps = {
    repo,
    outletId: OUTLET_ID,
    context: fixtureContext(),
    seller: fixtureSeller(),
    printFormat: "thermal_80" as const,
    postOnline: async () => ({ ok: false as const, code: "network", message: "" }),
    isOnline: () => false,
    now: () => new Date("2026-12-19T09:40:00Z"),
  };
  await submitSale(deps, fixtureSale(1));
  return repo;
}

const offlineOf = (input: { meta?: unknown }) => ((input.meta as Record<string, unknown>).offline ?? {}) as Record<string, unknown>;

describe("a bill made offline", () => {
  it("carries who made it and the device in meta.offline", async () => {
    const repo = await tillWithOneBill();
    const row = (await repo.getQueueRow(uuidOf(1)))!;
    expect(offlineOf(row.input)).toMatchObject({ billed_by: VICKY, device_id: DEVICE_ID, made_at: "2026-12-19T09:40:00.000Z" });
    expect(billedByOf(row)).toBe(VICKY);
    expect(isOwnBill(row, VICKY)).toBe(true);
    expect(isOwnBill(row, OWNER)).toBe(false);
  });

  it("a bill queued by an older app (no billed_by) counts as the signer's own, as before", async () => {
    const repo = await tillWithOneBill();
    const row = (await repo.getQueueRow(uuidOf(1)))!;
    const old = { ...row, input: { ...row.input, meta: { offline: { made_at: "2026-12-19T09:40:00.000Z" } } } };
    expect(billedByOf(old)).toBeNull();
    expect(isOwnBill(old, OWNER)).toBe(true);
  });
});

describe("the owner signed in on Vicky's tablet", () => {
  it("does not send Vicky's refused late bill again as her own", async () => {
    const repo = await tillWithOneBill();
    await repo.patchQueueRows([{ clientUuid: uuidOf(1), patch: { status: "conflict", lastCode: "backdated" } }]);
    expect(await ownerAcceptBackdatedBill(repo, uuidOf(1), "2026-12-21", OWNER)).toBe(false);
    expect((await repo.getQueueRow(uuidOf(1)))!.status).toBe("conflict");
    // Vicky's own login would (she cannot accept it on the server, but the till does not decide that).
    expect(await ownerAcceptBackdatedBill(repo, uuidOf(1), "2026-12-21", VICKY)).toBe(true);
  });

  it("accepts it with one tap: sent again marked accepted by the owner, still Vicky's bill", async () => {
    const repo = await tillWithOneBill();
    await repo.patchQueueRows([{ clientUuid: uuidOf(1), patch: { status: "conflict", lastCode: "backdated_closed" } }]);
    await approveBackdatedBill(repo, uuidOf(1), null, { redateToday: "2026-12-21", acceptedBy: OWNER });
    const row = (await repo.getQueueRow(uuidOf(1)))!;
    expect(row.status).toBe("pending");
    expect(row.input.invoice_date).toBe("2026-12-21");
    expect(offlineOf(row.input)).toMatchObject({ billed_by: VICKY, accepted_by: OWNER, redated_from: "2026-12-19" });
  });
});

describe("the bill page line", () => {
  it("reads who made an offline bill; nothing for a counter bill", () => {
    expect(offlineAttribution({ source: "pos_online", meta: { offline: { billed_by: VICKY } } })).toBeNull();
    expect(
      offlineAttribution({ source: "pos_offline", meta: { offline: { billed_by: VICKY, device_id: DEVICE_ID, made_at: "2026-12-19T09:40:00Z", redated_from: "2026-12-19" } } }),
    ).toEqual({ billedBy: VICKY, deviceId: DEVICE_ID, madeAt: "2026-12-19T09:40:00Z", redatedFrom: "2026-12-19" });
    expect(offlineAttribution({ source: "pos_offline", meta: { offline: { billed_by: "not-a-uuid" } } })).toMatchObject({ billedBy: null });
    expect(offlineAttribution({ source: "pos_offline", meta: null })).toEqual({ billedBy: null, deviceId: null, madeAt: null, redatedFrom: null });
  });
});
