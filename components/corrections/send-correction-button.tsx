"use client";

import { MessageCircle } from "lucide-react";
import { sendKhataWhatsApp } from "@/components/khata/use-khata-share";
import { Button } from "@/components/ui/button";
import { removedFromKhataMessage } from "@/lib/corrections/messages";

/**
 * On a bill that was moved to another customer: send the first customer the correction
 * ("put on your khata by mistake and removed") with their corrected statement link.
 * The change-buyer dialog offers the same right after the move, but that dialog closes
 * as soon as the bill shows as cancelled, so the button also lives here.
 */
export function SendCorrectionButton(props: {
  customerId: string;
  customerName: string;
  phone: string | null;
  shopName: string;
  invoiceNumber: string;
  invoiceDate: string;
  totalPaise: number;
}) {
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      className="bg-background"
      onClick={() =>
        void sendKhataWhatsApp({
          customerId: props.customerId,
          phone: props.phone,
          text: (link) =>
            removedFromKhataMessage({
              shopName: props.shopName,
              customerName: props.customerName,
              invoiceNumber: props.invoiceNumber,
              invoiceDate: props.invoiceDate,
              totalPaise: props.totalPaise,
              link,
            }),
        })
      }
    >
      <MessageCircle aria-hidden /> Send correction to {props.customerName || "the customer"}
    </Button>
  );
}
