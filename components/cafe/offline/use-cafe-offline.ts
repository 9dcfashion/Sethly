"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { loadOfflineSnapshotAction, syncOfflineKotAction } from "@/lib/cafe/actions";
import { dueKots, isFinalError, mergeOfflineOrders, needsLook, prunable, retryDelayMs, syncPayload } from "@/lib/cafe/offline/queue";
import { getCafeOfflineStore, type CafeOfflineStore } from "@/lib/cafe/offline/store";
import type { OfflineKot, OfflineKotDraft, OfflineOrderRef, OfflineSnapshot, OfflineTable } from "@/lib/cafe/offline/types";
import type { OrderMenu } from "@/lib/restaurant/types";

/** A saved menu older than this is read again while online. */
const SNAPSHOT_MAX_AGE_MS = 10 * 60 * 1000;
/** While KOTs are waiting, try again this often (also when the browser misses the "online" event). */
const POLL_MS = 10_000;

/**
 * Offline KOTs of one outlet on this tablet: the queue, sending it when the
 * internet is back (oldest first, one at a time, safe to repeat), the saved menu
 * and tables, and the tablet's name for its KOT numbers ("T1-3").
 */
export function useCafeOffline({ businessId, outletId, online }: { businessId: string; outletId: string; online: boolean }) {
  const router = useRouter();
  const [store, setStore] = useState<CafeOfflineStore | null>(null);
  const [kots, setKots] = useState<OfflineKot[]>([]);
  const [deviceLabel, setDeviceLabel] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<OfflineSnapshot | null>(null);
  const [syncing, setSyncing] = useState(false);
  const busy = useRef(false);

  useEffect(() => {
    void (async () => {
      const s = getCafeOfflineStore(businessId);
      if (!s) return;
      const [list, label, snap] = await Promise.all([s.listKots(outletId), s.deviceLabel(outletId), s.loadSnapshot(outletId)]);
      setStore(s);
      setKots(list);
      setDeviceLabel(label);
      setSnapshot(snap ?? null);
      const old = list.filter((k) => prunable(k, Date.now())).map((k) => k.id);
      if (old.length) await s.deleteKots(old);
    })();
  }, [businessId, outletId]);

  const reload = useCallback(async () => {
    if (store) setKots(await store.listKots(outletId));
  }, [store, outletId]);

  /** Send what is due. Stops at the first network failure (the internet is not really back). */
  const syncNow = useCallback(async () => {
    if (!store || busy.current || (typeof navigator !== "undefined" && !navigator.onLine)) return;
    busy.current = true;
    setSyncing(true);
    let sent = 0;
    try {
      const due = dueKots(await store.listKots(outletId), Date.now());
      for (const kot of due) {
        let result: Awaited<ReturnType<typeof syncOfflineKotAction>>;
        try {
          result = await syncOfflineKotAction(syncPayload(kot));
        } catch {
          break;
        }
        if (result.ok) {
          sent += 1;
          await store.patchKot(kot.id, {
            status: "synced",
            lastError: null,
            result: { orderId: result.data.order_id, orderNo: result.data.order_no, kotNo: result.data.kot_no, notes: result.data.notes },
          });
        } else if (isFinalError(result.error)) {
          await store.patchKot(kot.id, { status: "failed", lastError: result.error, attempts: kot.attempts + 1 });
        } else {
          await store.patchKot(kot.id, {
            status: "pending",
            lastError: result.error,
            attempts: kot.attempts + 1,
            nextAttemptAt: Date.now() + retryDelayMs(kot.attempts + 1),
          });
        }
      }
    } finally {
      busy.current = false;
      setSyncing(false);
      await reload();
    }
    if (sent > 0) {
      toast.success(`${sent} offline ${sent === 1 ? "KOT" : "KOTs"} sent to the kitchen screen`);
      router.refresh();
    }
  }, [store, outletId, reload, router]);

  // Back online, or KOTs still waiting: send them.
  const waiting = kots.some((k) => k.status === "pending" || k.status === "syncing");
  useEffect(() => {
    if (!online || !waiting) return;
    void syncNow();
    const timer = setInterval(() => void syncNow(), POLL_MS);
    return () => clearInterval(timer);
  }, [online, waiting, syncNow]);

  /** Save the menu, tables and running orders for the next outage (the board reads them again every 10 minutes). */
  const keepSnapshot = useCallback(
    async (menu: OrderMenu | null, tables: OfflineTable[] | null, orders?: { list: OfflineOrderRef[]; replace: boolean } | null) => {
      if (!store) return;
      const current = (await store.loadSnapshot(outletId)) ?? null;
      const next: OfflineSnapshot | null =
        menu || current
          ? {
              outletId,
              savedAt: menu ? Date.now() : (current?.savedAt ?? Date.now()),
              menu: menu ?? current!.menu,
              tables: tables ?? current?.tables ?? [],
              orders: mergeOfflineOrders(current?.orders, orders),
            }
          : null;
      if (!next) return;
      await store.saveSnapshot(next);
      setSnapshot(next);
    },
    [store, outletId],
  );

  /** While online: read the menu again when the saved one is missing or old. */
  const refreshSnapshot = useCallback(async () => {
    if (!store || (typeof navigator !== "undefined" && !navigator.onLine)) return;
    const current = await store.loadSnapshot(outletId);
    if (current && Date.now() - current.savedAt < SNAPSHOT_MAX_AGE_MS) return;
    try {
      const result = await loadOfflineSnapshotAction({ outlet_id: outletId });
      if (result.ok) await keepSnapshot(result.data.menu, result.data.tables);
    } catch {
      // Offline or the server is slow: the saved menu (if any) stays.
    }
  }, [store, outletId, keepSnapshot]);

  const add = useCallback(
    async (draft: OfflineKotDraft, printed: boolean): Promise<OfflineKot | null> => {
      if (!store) return null;
      const kot = await store.addKot(outletId, crypto.randomUUID(), draft, printed);
      await reload();
      return kot;
    },
    [store, outletId, reload],
  );

  const patch = useCallback(
    async (id: string, change: Partial<OfflineKot>) => {
      if (!store) return;
      await store.patchKot(id, change);
      await reload();
    },
    [store, reload],
  );

  const remove = useCallback(
    async (id: string) => {
      if (!store) return;
      await store.deleteKots([id]);
      await reload();
    },
    [store, reload],
  );

  const renameDevice = useCallback(
    async (label: string) => {
      if (!store) return;
      setDeviceLabel(await store.setDeviceLabel(outletId, label));
    },
    [store, outletId],
  );

  return {
    available: !!store,
    kots,
    waitingCount: kots.filter((k) => k.status === "pending" || k.status === "syncing").length,
    attention: kots.filter(needsLook),
    deviceLabel,
    snapshot,
    syncing,
    syncNow,
    keepSnapshot,
    refreshSnapshot,
    add,
    /** Staff looked at it (notes read, money settled). */
    done: (id: string) => patch(id, { doneAt: Date.now() }),
    /** Try a failed KOT again now. */
    retry: (id: string) => patch(id, { status: "pending", nextAttemptAt: 0, lastError: null }),
    remove,
    renameDevice,
  };
}

export type CafeOffline = ReturnType<typeof useCafeOffline>;
