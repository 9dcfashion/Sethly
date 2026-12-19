"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ScanBarcode } from "lucide-react";
import { Field, NativeSelect } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { registerSerialsAction } from "@/lib/trade/actions";
import { normaliseSerial, parseSerialList, SERIAL_PATTERN } from "@/lib/trade/serials";
import { useAction } from "@/lib/use-action";

/**
 * Scan the serials of pieces that came in, one after another: each scan (Enter) adds a chip.
 * A list can also be pasted. Save records them all; without a purchase bill they also go
 * into the stock count.
 */
export function ReceiveSerialsForm({
  products,
  outletId,
  initialProductId,
  purchaseBill,
}: {
  products: Array<{ id: string; name: string }>;
  outletId: string;
  initialProductId: string | null;
  /** Recording the pieces of a purchase bill: its stock is already counted. */
  purchaseBill: { id: string; label: string; quantities: Record<string, number>; recorded: Record<string, number> } | null;
}) {
  const [productId, setProductId] = useState(initialProductId ?? products[0]?.id ?? "");
  const [serials, setSerials] = useState<string[]>([]);
  const [text, setText] = useState("");
  const [addStock, setAddStock] = useState(!purchaseBill);
  const [note, setNote] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const { run, pending } = useAction();
  const router = useRouter();

  const billQty = purchaseBill ? (purchaseBill.quantities[productId] ?? 0) : null;
  const billDone = purchaseBill ? (purchaseBill.recorded[productId] ?? 0) : 0;

  function take(raw: string) {
    const { serials: found, invalid } = parseSerialList(raw);
    const fresh = found.filter((s) => !serials.includes(s));
    if (fresh.length) setSerials([...serials, ...fresh]);
    setNote(
      invalid.length
        ? `Not a serial: ${invalid.join(", ")}`
        : found.length > fresh.length
          ? "Already scanned"
          : null,
    );
    setText("");
  }

  function save() {
    if (!productId || serials.length === 0) return;
    run(
      () =>
        registerSerialsAction({
          product_id: productId,
          outlet_id: outletId,
          serials,
          purchase_bill_id: purchaseBill?.id ?? null,
          add_stock: purchaseBill ? false : addStock,
        }),
      {
        success: (r) => `${r.added} recorded${r.already_recorded.length ? `; ${r.already_recorded.length} were already recorded` : ""}`,
        onSuccess: () => {
          setSerials([]);
          router.refresh();
          inputRef.current?.focus();
        },
      },
    );
  }

  return (
    <div className="grid max-w-2xl gap-4 rounded-xl border bg-card p-3 sm:p-4">
      {purchaseBill ? <p className="text-sm text-muted-foreground">Purchase bill {purchaseBill.label}: its stock is already counted. Recording the serials only.</p> : null}
      <Field label="Product" htmlFor="receive-product" hint={billQty !== null ? `${billDone} of ${billQty} recorded on this bill` : "Only products with serial numbers turned on are listed."}>
        <NativeSelect
          id="receive-product"
          value={productId}
          onChange={(e) => {
            setProductId(e.target.value);
            setSerials([]);
          }}
        >
          {products.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </NativeSelect>
      </Field>
      <Field label="Scan each piece" htmlFor="receive-scan" hint="A scanner sends Enter after each code. You can also paste a list (one per line).">
        <div className="relative">
          <ScanBarcode className="pointer-events-none absolute top-1/2 left-3 size-5 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input
            ref={inputRef}
            id="receive-scan"
            autoFocus
            autoComplete="off"
            spellCheck={false}
            className="h-11 pl-10 font-mono"
            placeholder="Scan serial / IMEI"
            value={text}
            onChange={(e) => setText(e.target.value)}
            onPaste={(e) => {
              const pasted = e.clipboardData.getData("text");
              if (/[\n,;\t]/.test(pasted)) {
                e.preventDefault();
                take(pasted);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                if (text.trim()) take(text);
                else save();
              }
            }}
          />
        </div>
      </Field>
      {note ? (
        <p className="text-sm text-destructive" role="alert">
          {note}
        </p>
      ) : null}
      <div>
        <p className="mb-1.5 text-sm font-medium">
          {serials.length} scanned{billQty !== null ? ` (bill has ${billQty - billDone} left to record)` : ""}
        </p>
        <ul className="flex flex-wrap gap-1.5" aria-label="Scanned serial numbers">
          {serials.map((s) => (
            <li key={s}>
              <button
                type="button"
                className="h-9 rounded-lg border bg-background px-2.5 font-mono text-sm hover:bg-muted"
                aria-label={`Remove ${s}`}
                onClick={() => setSerials(serials.filter((x) => x !== s))}
              >
                {s} ×
              </button>
            </li>
          ))}
        </ul>
      </div>
      {!purchaseBill ? (
        <label className="flex items-center gap-3 text-sm">
          <Switch checked={addStock} onCheckedChange={setAddStock} aria-label="Add them to the stock count" />
          Add them to the stock count (turn off if the stock was already entered, e.g. on a purchase bill)
        </label>
      ) : null}
      <div className="flex justify-end">
        <Button type="button" size="lg" disabled={pending || serials.length === 0 || !productId || serials.some((s) => !SERIAL_PATTERN.test(normaliseSerial(s)))} onClick={save}>
          Save {serials.length || ""} serial{serials.length === 1 ? "" : "s"}
        </Button>
      </div>
    </div>
  );
}
