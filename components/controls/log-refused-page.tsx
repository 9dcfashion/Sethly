"use client";

import { useEffect, useRef } from "react";
import { logBackedOut } from "@/lib/controls/log-refusal";

/**
 * On the "no access" page: someone tried something on a paid bill their role cannot do (a
 * cashier going to the credit note page to refund a paid bill). Logged once as a refused
 * attempt; two in 10 minutes alert the owner. Wave 3: only when the page says what was tried
 * (a sensitive action), so landing on a page the role does not have is not counted.
 */
export function LogRefusedPage({
  outletId,
  action,
  billId,
  billLabel,
}: {
  outletId: string;
  action: string;
  billId: string | null;
  billLabel: string | null;
}) {
  const sent = useRef(false);
  useEffect(() => {
    if (sent.current) return;
    sent.current = true;
    logBackedOut({
      outletId,
      action,
      documentType: billId ? "bill" : null,
      documentId: billId,
      documentLabel: billLabel,
    });
  }, [outletId, action, billId, billLabel]);
  return null;
}
