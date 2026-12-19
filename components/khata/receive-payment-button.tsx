"use client";

import { useState } from "react";
import { IndianRupee } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ReceivePaymentDialog } from "./receive-payment-dialog";

/** A "Receive" button that opens the receive-payment dialog (lists, POS). The khata is loaded on open. */
export function ReceivePaymentButton({
  customerId,
  customerName,
  customerPhone,
  outletId,
  shopName,
  label = "Receive",
  size = "sm",
  variant = "outline",
  className,
}: {
  customerId: string;
  customerName: string;
  customerPhone: string | null;
  outletId: string;
  shopName: string;
  label?: string;
  size?: "sm" | "default" | "xs";
  variant?: "outline" | "default" | "brand" | "ghost";
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="button" size={size} variant={variant} className={className} onClick={() => setOpen(true)} aria-label={`Receive payment from ${customerName}`}>
        <IndianRupee aria-hidden /> {label}
      </Button>
      {open ? (
        <ReceivePaymentDialog
          open
          onOpenChange={setOpen}
          customerId={customerId}
          customerName={customerName}
          customerPhone={customerPhone}
          outletId={outletId}
          shopName={shopName}
        />
      ) : null}
    </>
  );
}
