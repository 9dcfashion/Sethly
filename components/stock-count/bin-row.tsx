"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatQty } from "@/lib/money";
import { clearStockBinAction } from "@/lib/stock-count/extras-actions";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";

/** One item in a bin, with one tap for what happened to it (all of it, unless a smaller number is typed). */
export function BinRow(props: {
  outletId: string;
  productId: string;
  name: string;
  unit: string;
  bin: "damaged" | "expired";
  quantity: string;
  since: string;
  canAdjust: boolean;
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [qty, setQty] = useState(formatQty(props.quantity));
  const act = (action: "thrown" | "returned" | "to_shelf", done: string) =>
    run(
      () => clearStockBinAction({ outlet_id: props.outletId, product_id: props.productId, bin: props.bin, quantity: qty.trim(), action }),
      { success: done, onSuccess: () => router.refresh() },
    );
  return (
    <li className="flex flex-wrap items-center gap-3 rounded-xl border bg-card px-3 py-2">
      <div className="min-w-0 flex-1">
        <p className="font-medium">{props.name}</p>
        <p className="text-xs text-muted-foreground">
          {props.bin === "damaged" ? "Damaged" : "Expired"} · {formatQty(props.quantity)} {props.unit} since {props.since}
        </p>
      </div>
      {props.canAdjust ? (
        <>
          <Input inputMode="decimal" className="tabular h-11 w-20 text-right" aria-label={`How many ${props.name}`} value={qty} onChange={(e) => setQty(e.target.value)} />
          <Button type="button" variant="outline" className="h-11" disabled={pending} onClick={() => act("thrown", "Thrown away")}>
            Thrown away
          </Button>
          <Button type="button" variant="outline" className="h-11" disabled={pending} onClick={() => act("returned", "Sent back to the supplier")}>
            Sent back
          </Button>
          <Button type="button" variant="ghost" className="h-11" disabled={pending} onClick={() => act("to_shelf", "Back on the shelf")}>
            Back on shelf
          </Button>
        </>
      ) : null}
    </li>
  );
}
