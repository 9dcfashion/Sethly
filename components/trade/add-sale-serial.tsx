"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { addSaleSerialAction } from "@/lib/trade/actions";
import { useAction } from "@/lib/use-action";

/** A piece that went out without its serial (e.g. billed from a pre-order): scan it here. */
export function AddSaleSerial({ invoiceItemId, missing }: { invoiceItemId: string; missing: number }) {
  const [serial, setSerial] = useState("");
  const { run, pending } = useAction();
  const router = useRouter();
  return (
    <form
      className="mt-1.5 flex gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        run(() => addSaleSerialAction({ invoice_item_id: invoiceItemId, serial }), {
          success: "Serial added to the bill",
          onSuccess: () => {
            setSerial("");
            router.refresh();
          },
        });
      }}
    >
      <Input
        aria-label="Serial of a piece on this line"
        placeholder={`${missing} piece${missing === 1 ? "" : "s"} without a serial: scan it`}
        className="h-9 font-mono"
        autoComplete="off"
        value={serial}
        onChange={(e) => setSerial(e.target.value)}
      />
      <Button type="submit" size="sm" disabled={pending || serial.trim().length < 2}>
        Add
      </Button>
    </form>
  );
}
