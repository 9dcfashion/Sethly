"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Plus, X } from "lucide-react";
import { Field, NativeSelect } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { saveKitAction, setProductSerialsAction } from "@/lib/trade/actions";
import { kitAvailability, kitRate } from "@/lib/trade/money";
import { kitTaxNote } from "@/lib/trade/notes";
import type { KitComponentRow } from "@/lib/trade/queries";
import { useAction } from "@/lib/use-action";

/** Serial / IMEI numbers and warranty of a product: saved as soon as they change. */
export function ProductSerialsEditor({ productId, trackSerials, warrantyMonths, disabled }: { productId: string; trackSerials: boolean; warrantyMonths: number | null; disabled: boolean }) {
  const [on, setOn] = useState(trackSerials);
  const [months, setMonths] = useState(warrantyMonths === null ? "" : String(warrantyMonths));
  const { run, pending } = useAction();
  const router = useRouter();
  const save = (nextOn: boolean, nextMonths: string) =>
    run(() => setProductSerialsAction({ product_id: productId, track_serials: nextOn, warranty_months: nextMonths.trim() ? Number(nextMonths) : null }), {
      success: "Saved",
      onSuccess: () => router.refresh(),
      onError: () => setOn(trackSerials),
    });
  return (
    <div className="grid gap-3">
      <label className="flex items-start gap-3">
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-medium">Serial / IMEI numbers</span>
          <span className="block text-xs text-muted-foreground">Billing asks for the serial of each piece and prints it on the bill.</span>
        </span>
        <Switch
          checked={on}
          disabled={disabled || pending}
          onCheckedChange={(v) => {
            setOn(v);
            save(v, months);
          }}
          aria-label="Serial / IMEI numbers"
        />
      </label>
      {on ? (
        <Field label="Warranty (months)" htmlFor="warranty-months" hint="Counted from the bill date; shown when you look a piece up.">
          <Input id="warranty-months" inputMode="numeric" className="max-w-32" value={months} disabled={disabled} onChange={(e) => setMonths(e.target.value)} onBlur={() => months !== (warrantyMonths === null ? "" : String(warrantyMonths)) && save(on, months)} />
        </Field>
      ) : null}
    </div>
  );
}

/**
 * The items in a kit / hamper. Selling one kit takes each item out of stock. Sold for one
 * price it is a mixed supply: taxed at the highest rate of its items (shown live).
 */
export function KitEditor({ kitId, initial, options, disabled }: { kitId: string; initial: KitComponentRow[]; options: Array<{ id: string; name: string; gst_rate: number; hsn_code: string | null }>; disabled: boolean }) {
  const [rows, setRows] = useState(initial.map((r) => ({ component_id: r.component_id, quantity: r.quantity })));
  const [pick, setPick] = useState("");
  const { run, pending } = useAction();
  const router = useRouter();
  const byId = new Map(options.map((o) => [o.id, o]));
  const stockOf = new Map(initial.map((r) => [r.component_id, r.stock]));
  const parts = rows.map((r) => {
    const o = byId.get(r.component_id);
    return { name: o?.name ?? "Item", gstRate: Number(o?.gst_rate ?? 0), hsnCode: o?.hsn_code ?? null, quantity: r.quantity || "0", stock: stockOf.get(r.component_id) ?? null };
  });
  const rate = kitRate(parts);
  const avail = kitAvailability(parts);

  return (
    <div className="grid gap-3">
      <p className="text-sm font-medium">Kit / hamper items</p>
      {rows.length ? (
        <ul className="grid gap-1.5">
          {rows.map((r, i) => (
            <li key={r.component_id} className="flex items-center gap-2 text-sm">
              <span className="min-w-0 flex-1 truncate">
                {byId.get(r.component_id)?.name ?? "Item"} <span className="text-xs text-muted-foreground">GST {byId.get(r.component_id)?.gst_rate ?? 0}%</span>
              </span>
              <Input
                aria-label={`How many ${byId.get(r.component_id)?.name ?? "items"} in one kit`}
                inputMode="decimal"
                className="h-9 w-20 text-right"
                value={r.quantity}
                disabled={disabled}
                onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, quantity: e.target.value } : x)))}
              />
              <Button type="button" variant="ghost" size="icon" disabled={disabled} aria-label="Remove" onClick={() => setRows(rows.filter((_, j) => j !== i))}>
                <X aria-hidden />
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-muted-foreground">Add the products that go in one kit. The kit then has no stock of its own.</p>
      )}
      {!disabled ? (
        <div className="flex gap-2">
          <NativeSelect aria-label="Add an item" value={pick} onChange={(e) => setPick(e.target.value)}>
            <option value="">Add an item…</option>
            {options
              .filter((o) => o.id !== kitId && !rows.some((r) => r.component_id === o.id))
              .map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name}
                </option>
              ))}
          </NativeSelect>
          <Button
            type="button"
            variant="outline"
            disabled={!pick}
            onClick={() => {
              setRows([...rows, { component_id: pick, quantity: "1" }]);
              setPick("");
            }}
          >
            <Plus aria-hidden /> Add
          </Button>
        </div>
      ) : null}
      {rows.length ? (
        <p className="rounded-lg bg-muted/60 px-3 py-2 text-sm">
          {kitTaxNote(rate.gstRate, rate.setBy)}
          {rate.hsnCode ? ` · HSN ${rate.hsnCode}` : ""}
          {avail.makes !== null ? ` · stock makes ${avail.makes}` : ""}
        </p>
      ) : null}
      {!disabled ? (
        <div>
          <Button
            type="button"
            disabled={pending}
            onClick={() =>
              run(() => saveKitAction({ kit_id: kitId, items: rows }), {
                success: (r) => (r.is_kit ? `Kit saved: GST ${Number(r.gst_rate)}%` : "No longer a kit"),
                onSuccess: () => router.refresh(),
              })
            }
          >
            Save kit
          </Button>
        </div>
      ) : null}
    </div>
  );
}
