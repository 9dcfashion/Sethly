"use client";

import { useEffect, useRef } from "react";
import { logRefusalAction } from "@/lib/controls/actions";
import { deviceInfo } from "@/lib/controls/device";

/**
 * On the "no access" page: someone opened a page their role cannot use (a cashier going to
 * the credit note page to refund a paid bill). Logged once as a refused attempt; two in 10
 * minutes alert the owner.
 */
export function LogRefusedPage({ outletId }: { outletId: string }) {
  const sent = useRef(false);
  useEffect(() => {
    if (sent.current) return;
    sent.current = true;
    let from: string | null = null;
    try {
      from = document.referrer ? new URL(document.referrer).pathname.slice(0, 200) : null;
    } catch {
      from = null;
    }
    void logRefusalAction({
      outlet_id: outletId,
      action: "page",
      document_label: from ? `From ${from}` : "A page their role cannot use",
      device_key: deviceInfo().device_key,
      detail: { from },
    }).catch(() => undefined);
  }, [outletId]);
  return null;
}
