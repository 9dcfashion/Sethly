"use client";

import { useEffect, useState } from "react";
import { Loader2, ScanBarcode } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { CatalogProduct } from "@/lib/pos/types";
import { serialsInStockAction } from "@/lib/trade/actions";
import { normaliseSerial } from "@/lib/trade/serials";
import { cn } from "@/lib/utils";

/**
 * POS: a serial-tracked product was picked. Scan the box's serial / IMEI (Enter) or tap
 * one of the pieces in stock. One tap or one scan adds the piece to the bill.
 */
export function SerialPickDialog({
  product,
  outletId,
  onSerial,
  onOpenChange,
  onClosed,
  taken,
}: {
  product: CatalogProduct | null;
  outletId: string;
  /** Returns an error message, or null when the piece went on the bill. */
  onSerial: (product: CatalogProduct, serial: string) => string | null;
  onOpenChange: (open: boolean) => void;
  onClosed?: () => boolean | void;
  /** Serials already on the bill (not offered again). */
  taken: string[];
}) {
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [stock, setStock] = useState<{ productId: string; serials: string[] } | null>(null);
  const productId = product?.id ?? null;

  useEffect(() => {
    if (!productId) return;
    let cancelled = false;
    serialsInStockAction({ product_id: productId, outlet_id: outletId }).then(
      (r) => !cancelled && setStock({ productId, serials: r.ok ? r.data : [] }),
      () => !cancelled && setStock({ productId, serials: [] }),
    );
    return () => {
      cancelled = true;
    };
  }, [productId, outletId]);

  const loading = !!productId && stock?.productId !== productId;
  const typed = normaliseSerial(text);
  const available = (stock?.productId === productId ? stock.serials : []).filter((s) => !taken.includes(s));
  const shown = typed ? available.filter((s) => s.includes(typed)) : available;

  function pick(serial: string) {
    if (!product) return;
    const problem = onSerial(product, serial);
    if (problem) {
      setError(problem);
      return;
    }
    setText("");
    setError(null);
    onOpenChange(false);
  }

  return (
    <Dialog
      open={!!product}
      onOpenChange={(open) => {
        if (!open) {
          setText("");
          setError(null);
        }
        onOpenChange(open);
      }}
    >
      <DialogContent
        className="max-h-[calc(100dvh-1rem)] overflow-y-auto sm:max-w-md"
        onCloseAutoFocus={(e) => {
          if (onClosed?.() !== false) e.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>Serial / IMEI of {product?.name}</DialogTitle>
          <DialogDescription>Scan the barcode on the box, or tap a piece in stock. It prints on the bill.</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (!typed) return;
            // The last few digits are enough when they match one piece in stock.
            pick(available.includes(typed) ? typed : shown.length === 1 ? shown[0] : typed);
          }}
        >
          <div className="relative">
            <ScanBarcode className="pointer-events-none absolute top-1/2 left-3 size-5 -translate-y-1/2 text-muted-foreground" aria-hidden />
            <Input
              autoFocus
              aria-label="Serial or IMEI number"
              placeholder="Scan or type the serial / IMEI"
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              value={text}
              aria-invalid={error ? true : undefined}
              onChange={(e) => {
                setText(e.target.value);
                setError(null);
              }}
              className="h-11 pl-10 font-mono text-base"
            />
          </div>
          {error ? (
            <p className="text-sm text-destructive" role="alert">
              {error}
            </p>
          ) : null}
          <div>
            <p className="mb-1.5 text-xs font-medium text-muted-foreground">
              {loading ? "Loading pieces in stock…" : available.length ? `In stock here (${available.length})` : "No serial numbers recorded in stock. Scan the box: it is recorded as you sell."}
            </p>
            {loading ? (
              <Loader2 className="size-4 animate-spin text-muted-foreground" aria-hidden />
            ) : (
              <div className="flex max-h-48 flex-wrap gap-1.5 overflow-y-auto" role="group" aria-label="Pieces in stock">
                {shown.slice(0, 60).map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => pick(s)}
                    className={cn(
                      "h-10 rounded-lg border bg-card px-3 font-mono text-sm outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50",
                      s === typed && "border-navy",
                    )}
                  >
                    {s}
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!typed}>
              Add to bill
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
