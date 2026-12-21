"use client";

import { useCallback, useRef } from "react";
import { useRouter } from "next/navigation";
import { posSchemePickupAction } from "@/lib/gst/device-pickup-actions";
import { getOfflineRepo } from "@/lib/offline/db";
import { applyRoll } from "@/lib/offline/device-roll";

/**
 * D28: called by the till on every online refresh. When the shop has switched to regular GST
 * since the page loaded, the till reloads its tax context (the bill on screen stays) and the
 * saved offline page; a billing tablet takes over its new bill series (lib/offline/device-roll).
 * Never throws: on any failure the till simply tries again at the next refresh.
 */
export function useSchemePickup({ businessId, outletId, scheme }: { businessId: string; outletId: string; scheme: string }) {
  const router = useRouter();
  const busy = useRef(false);
  return useCallback(async () => {
    if (busy.current || typeof navigator === "undefined" || !navigator.onLine) return;
    busy.current = true;
    try {
      const repo = getOfflineRepo(businessId);
      const device = repo ? await repo.getDevice(outletId).catch(() => undefined) : undefined;
      const live = device && !device.revoked ? device : undefined;
      const result = await posSchemePickupAction({ outlet_id: outletId, device: live ? { id: live.deviceId, key: live.key } : null });
      if (!result.ok) return;
      const roll = result.data.roll;
      if (roll && repo && live && live.deviceId !== roll.device_id) {
        await repo.updateDevice(outletId, (d) => applyRoll(d, roll)).catch(() => undefined);
      }
      if (result.data.scheme !== scheme) {
        router.refresh();
        // The page kept for starting offline must carry the new tax context too.
        void navigator.serviceWorker?.getRegistration().then((r) => r?.active?.postMessage({ type: "EKDUM_WARM_POS" }));
      }
    } catch {
      // Offline or the server did not answer: next refresh.
    } finally {
      busy.current = false;
    }
  }, [businessId, outletId, scheme, router]);
}
