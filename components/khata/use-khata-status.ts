"use client";

import { useEffect, useState } from "react";
import { normaliseMobile } from "@/lib/gst";
import { khataStatusAction } from "@/lib/khata/actions";
import type { KhataStatus } from "@/lib/khata/types";

/**
 * The khata of the customer on the bill (saved customer, or a mobile number that
 * is theirs or a linked payer's). Null while loading, offline, or when there is no khata.
 * `version` re-fetches (e.g. after a payment was taken).
 */
export function useKhataStatus(customerId: string | null | undefined, phone?: string | null, version = 0): KhataStatus | null {
  const [status, setStatus] = useState<{ key: string; value: KhataStatus | null } | null>(null);
  const e164 = customerId ? null : normaliseMobile(phone);
  const key = customerId ? `c:${customerId}` : e164 ? `p:${e164}` : "";

  useEffect(() => {
    if (!key) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      khataStatusAction(customerId ? { customer_id: customerId } : { phone: e164 }).then(
        (r) => !cancelled && setStatus({ key, value: r.ok ? r.data : null }),
        () => !cancelled && setStatus({ key, value: null }),
      );
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [key, customerId, e164, version]);

  return key && status?.key === key ? status.value : null;
}
