"use client";

import { Clock3 } from "lucide-react";
import { Button } from "@/components/ui/button";

/**
 * "Pay later" on a café counter's billing screen: the bill (and its KOT) is saved
 * unpaid, as money due to collect at pickup. One tap; works offline like any bill.
 */
export function PayLaterButton({
  onClick,
  disabled,
  onAccount,
  className,
}: {
  onClick: () => void;
  disabled?: boolean;
  /** A customer is on the bill: it goes on their account. */
  onAccount: boolean;
  className?: string;
}) {
  return (
    <Button
      type="button"
      variant="outline"
      className={className}
      disabled={disabled}
      onClick={onClick}
      title={onAccount ? "Save the bill unpaid, on this customer's account" : "Save the bill unpaid: the guest pays at pickup (listed as money due)"}
    >
      <Clock3 aria-hidden /> Pay later
    </Button>
  );
}
