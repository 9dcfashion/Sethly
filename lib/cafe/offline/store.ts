import Dexie, { type Table } from "dexie";
import { getOfflineDb } from "@/lib/offline/db";
import { cleanDeviceLabel, newOfflineKot } from "./queue";
import type { OfflineKot, OfflineKotDraft, OfflineSnapshot } from "./types";

/**
 * Where a café tablet keeps offline KOTs: its own IndexedDB per business
 * (`sethly-cafe-{businessId}`), apart from the offline POS database so neither
 * can break the other. Every outlet-level row carries its outlet id.
 */

interface MetaRow {
  key: string;
  value: unknown;
}

class CafeOfflineDb extends Dexie {
  kots!: Table<OfflineKot, string>;
  snapshots!: Table<OfflineSnapshot, string>;
  meta!: Table<MetaRow, string>;

  constructor(businessId: string) {
    super(`sethly-cafe-${businessId}`);
    // Version 1. To change the shape later add version(2) with an upgrade; never edit a shipped version.
    this.version(1).stores({
      kots: "id, outletId, status, takenAt",
      snapshots: "outletId",
      meta: "key",
    });
  }
}

const open = new Map<string, CafeOfflineDb>();

function db(businessId: string): CafeOfflineDb | null {
  if (typeof window === "undefined" || typeof indexedDB === "undefined" || !businessId) return null;
  let found = open.get(businessId);
  if (!found) {
    found = new CafeOfflineDb(businessId);
    open.set(businessId, found);
  }
  return found;
}

const seqKey = (outletId: string) => `seq.${outletId}`;
const labelKey = (outletId: string) => `label.${outletId}`;

export interface CafeOfflineStore {
  saveSnapshot(snapshot: OfflineSnapshot): Promise<void>;
  loadSnapshot(outletId: string): Promise<OfflineSnapshot | undefined>;
  listKots(outletId: string): Promise<OfflineKot[]>;
  /** Number and save a new KOT in one transaction (two tabs never get the same number). */
  addKot(outletId: string, id: string, draft: OfflineKotDraft, printed: boolean): Promise<OfflineKot>;
  patchKot(id: string, patch: Partial<OfflineKot>): Promise<void>;
  deleteKots(ids: string[]): Promise<void>;
  deviceLabel(outletId: string): Promise<string>;
  setDeviceLabel(outletId: string, label: string): Promise<string>;
}

/** The tablet's name: what the owner typed, else the POS device prefix, else a short random one. */
async function readLabel(d: CafeOfflineDb, businessId: string, outletId: string): Promise<string> {
  const saved = cleanDeviceLabel((await d.meta.get(labelKey(outletId)))?.value as string | undefined);
  if (saved) return saved;
  let label: string | null = null;
  try {
    const pos = await getOfflineDb(businessId)?.device.get(outletId);
    label = cleanDeviceLabel(pos?.prefix);
  } catch {
    label = null;
  }
  label ??= `T${Math.floor(Math.random() * 90 + 10)}`;
  await d.meta.put({ key: labelKey(outletId), value: label });
  return label;
}

export function getCafeOfflineStore(businessId: string): CafeOfflineStore | null {
  const d = db(businessId);
  if (!d) return null;
  return {
    async saveSnapshot(snapshot) {
      await d.snapshots.put(snapshot);
    },
    loadSnapshot(outletId) {
      return d.snapshots.get(outletId);
    },
    async listKots(outletId) {
      return (await d.kots.where("outletId").equals(outletId).toArray()).sort((a, b) => a.takenAt - b.takenAt);
    },
    async addKot(outletId, id, draft, printed) {
      const label = await readLabel(d, businessId, outletId);
      return d.transaction("rw", d.kots, d.meta, async () => {
        const existing = await d.kots.get(id);
        if (existing) return existing;
        const seq = Number((await d.meta.get(seqKey(outletId)))?.value ?? 0) + 1;
        await d.meta.put({ key: seqKey(outletId), value: seq });
        const kot = newOfflineKot({ id, outletId, deviceLabel: label, seq, draft, now: Date.now(), printed });
        await d.kots.put(kot);
        return kot;
      });
    },
    async patchKot(id, patch) {
      await d.kots.update(id, patch);
    },
    async deleteKots(ids) {
      await d.kots.bulkDelete(ids);
    },
    deviceLabel(outletId) {
      return readLabel(d, businessId, outletId);
    },
    async setDeviceLabel(outletId, label) {
      const clean = cleanDeviceLabel(label) ?? (await readLabel(d, businessId, outletId));
      await d.meta.put({ key: labelKey(outletId), value: clean });
      return clean;
    },
  };
}
