"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Plus, Trash2 } from "lucide-react";
import { Field, MoneyInput, NativeSelect } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { formatDate } from "@/lib/dates";
import { validateGstin } from "@/lib/gst";
import { deleteItc01LineAction, saveItc01LineAction } from "@/lib/gst/composition-actions";
import { ITC01_KIND_LABELS, type Itc01Kind } from "@/lib/gst/itc01";
import { Decimal, paiseToRupees, roundPaise, rupeesToPaise } from "@/lib/money";
import { useAction } from "@/lib/use-action";

// 12 % and 28 % stay for bills from before GST 2.0 (22 Sep 2025).
const RATES = [0.25, 3, 5, 12, 18, 28, 40];

export interface Itc01Prefill {
  product_id?: string | null;
  description?: string;
  quantity?: string;
  unit_code?: string | null;
  gst_rate?: number;
}

/**
 * D28: one purchase bill from before Sethly for stock (or a machine) held when the shop left
 * composition. Type the bill as printed: value, rate and the GST on it (filled in from the
 * rate, change it to match the bill). The app leaves out bills more than a year old and cuts
 * capital goods by 5 points a quarter by itself.
 */
export function Itc01LineDialog({
  open,
  onOpenChange,
  prefill,
  lastDate,
  stateCode,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  prefill: Itc01Prefill | null;
  /** The day before the switch: the latest date a bill can have. */
  lastDate: string;
  stateCode: string;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-1rem)] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Add a purchase bill</DialogTitle>
          <DialogDescription>For stock you still had on {formatDate(lastDate)}. Copy it from the supplier&apos;s bill.</DialogDescription>
        </DialogHeader>
        {open ? <LineForm key={prefill?.product_id ?? "new"} prefill={prefill} lastDate={lastDate} stateCode={stateCode} onDone={() => onOpenChange(false)} /> : null}
      </DialogContent>
    </Dialog>
  );
}

function LineForm({ prefill, lastDate, stateCode, onDone }: { prefill: Itc01Prefill | null; lastDate: string; stateCode: string; onDone: () => void }) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [kind, setKind] = useState<Itc01Kind>("input");
  const [gstin, setGstin] = useState("");
  const [number, setNumber] = useState("");
  const [date, setDate] = useState("");
  const [description, setDescription] = useState(prefill?.description ?? "");
  const [quantity, setQuantity] = useState(prefill?.quantity ?? "");
  const [value, setValue] = useState("");
  const [rate, setRate] = useState(prefill?.gst_rate ?? 18);
  const [tax, setTax] = useState("");
  const [taxTouched, setTaxTouched] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const otherState = gstin.length >= 2 && gstin.slice(0, 2) !== stateCode;

  const autoTax = (v: string, r: number) => {
    const p = rupeesToPaise(v || "0");
    return p === null ? "" : paiseToRupees(roundPaise(new Decimal(p).times(r).dividedBy(100)));
  };

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const valuePaise = rupeesToPaise(value || "0");
    const taxPaise = rupeesToPaise((taxTouched ? tax : autoTax(value, rate)) || "0");
    const g = gstin.trim().toUpperCase();
    const check = g ? validateGstin(g) : null;
    if (check && !check.valid) return setError(`Supplier GSTIN: ${check.message}`);
    if (!number.trim()) return setError("Enter the bill number");
    if (!date) return setError("Enter the bill date");
    if (date > lastDate) return setError(`The bill must be dated on or before ${formatDate(lastDate)}`);
    if (!description.trim()) return setError("Say what was bought");
    if (valuePaise === null || valuePaise <= 0) return setError("Enter the value before tax");
    if (taxPaise === null || taxPaise <= 0) return setError("Enter the GST shown on the bill");
    const qty = quantity.trim() === "" ? null : Number(quantity);
    if (qty !== null && !(qty > 0)) return setError("Enter the quantity as a number");
    const cgst = otherState ? 0 : Math.round(taxPaise / 2);
    setError(null);
    run(
      () =>
        saveItc01LineAction({
          kind,
          supplier_gstin: g || null,
          invoice_number: number.trim(),
          invoice_date: date,
          description: description.trim(),
          product_id: prefill?.product_id ?? null,
          quantity: qty,
          unit_code: qty !== null ? (prefill?.unit_code ?? null) : null,
          taxable_paise: valuePaise,
          gst_rate: rate,
          igst_paise: otherState ? taxPaise : 0,
          cgst_paise: cgst,
          sgst_paise: otherState ? 0 : taxPaise - cgst,
          cess_paise: 0,
        }),
      {
        success: "Bill added",
        onSuccess: () => {
          onDone();
          router.refresh();
        },
        onError: setError,
      },
    );
  }

  return (
    <form onSubmit={submit} className="grid gap-3">
      <Field label="What was bought" htmlFor="itc-kind">
        <NativeSelect id="itc-kind" value={kind} onChange={(e) => setKind(e.target.value as Itc01Kind)}>
          {(Object.keys(ITC01_KIND_LABELS) as Itc01Kind[]).map((k) => (
            <option key={k} value={k}>
              {ITC01_KIND_LABELS[k]}
            </option>
          ))}
        </NativeSelect>
      </Field>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Bill number" htmlFor="itc-no">
          <Input id="itc-no" value={number} onChange={(e) => setNumber(e.target.value)} maxLength={30} autoFocus />
        </Field>
        <Field label="Bill date" htmlFor="itc-date">
          <Input id="itc-date" type="date" value={date} max={lastDate} onChange={(e) => setDate(e.target.value)} />
        </Field>
        <Field label="Supplier GSTIN" htmlFor="itc-gstin" hint={otherState ? "Another state: the GST is IGST." : "Optional"}>
          <Input id="itc-gstin" value={gstin} onChange={(e) => setGstin(e.target.value.toUpperCase())} maxLength={15} className="tabular" />
        </Field>
        <Field label="Item" htmlFor="itc-desc">
          <Input id="itc-desc" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={200} />
        </Field>
        <Field label="Quantity still in stock" htmlFor="itc-qty" hint="Optional">
          <Input id="itc-qty" inputMode="decimal" value={quantity} onChange={(e) => setQuantity(e.target.value)} />
        </Field>
        <Field label="GST rate" htmlFor="itc-rate">
          <NativeSelect
            id="itc-rate"
            value={String(rate)}
            onChange={(e) => {
              setRate(Number(e.target.value));
              if (!taxTouched) setTax(autoTax(value, Number(e.target.value)));
            }}
          >
            {RATES.map((r) => (
              <option key={r} value={r}>
                {r}%
              </option>
            ))}
          </NativeSelect>
        </Field>
        <Field label="Value before tax" htmlFor="itc-value">
          <MoneyInput
            id="itc-value"
            value={value}
            onChange={(e) => {
              setValue(e.target.value);
              if (!taxTouched) setTax(autoTax(e.target.value, rate));
            }}
          />
        </Field>
        <Field label={otherState ? "IGST on the bill" : "GST on the bill (CGST + SGST)"} htmlFor="itc-tax">
          <MoneyInput
            id="itc-tax"
            value={taxTouched ? tax : autoTax(value, rate)}
            onChange={(e) => {
              setTaxTouched(true);
              setTax(e.target.value);
            }}
          />
        </Field>
      </div>
      {error ? <p className="text-sm text-destructive">{error}</p> : null}
      <DialogFooter>
        <Button type="submit" disabled={pending}>
          Add bill
        </Button>
      </DialogFooter>
    </form>
  );
}

/** "Add a purchase bill" with nothing filled in, or "Add its bill" for one item of stock no bill covers. */
export function Itc01AddButton({
  prefill,
  lastDate,
  stateCode,
  label,
  variant = "outline",
}: {
  prefill?: Itc01Prefill | null;
  lastDate: string;
  stateCode: string;
  label: string;
  variant?: "outline" | "default" | "ghost";
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="button" size="sm" variant={variant} onClick={() => setOpen(true)}>
        <Plus aria-hidden /> {label}
      </Button>
      <Itc01LineDialog open={open} onOpenChange={setOpen} prefill={prefill ?? null} lastDate={lastDate} stateCode={stateCode} />
    </>
  );
}

/** Remove a typed bill (one tap: it is only a working line, nothing is filed). */
export function Itc01RemoveButton({ id, label }: { id: string; label: string }) {
  const router = useRouter();
  const { run, pending } = useAction();
  return (
    <Button
      type="button"
      size="icon"
      variant="ghost"
      aria-label={`Remove ${label}`}
      disabled={pending}
      onClick={() => run(() => deleteItc01LineAction({ id }), { success: "Removed", onSuccess: () => router.refresh() })}
    >
      <Trash2 aria-hidden />
    </Button>
  );
}
