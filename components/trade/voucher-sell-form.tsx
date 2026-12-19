"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Field, MoneyInput } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatINR, rupeesToPaise } from "@/lib/money";
import { newClientUuid } from "@/lib/pos/uuid";
import { sellVouchersAction } from "@/lib/trade/actions";
import { useAction } from "@/lib/use-action";
import { cn } from "@/lib/utils";

const VALUES = [500, 1000, 2000, 5000];
const MODES = [
  { value: "cash", label: "Cash" },
  { value: "upi", label: "UPI" },
  { value: "card", label: "Card" },
  { value: "bank_transfer", label: "Bank" },
] as const;

/** Sell vouchers on one screen: how many, worth, expiry, paid by. No GST: a voucher is not a sale of goods. */
export function VoucherSellForm({ outletId, defaultExpiry }: { outletId: string; defaultExpiry: string }) {
  const [clientUuid, setClientUuid] = useState(newClientUuid);
  const [quantity, setQuantity] = useState("1");
  const [value, setValue] = useState("1000");
  const [expires, setExpires] = useState(defaultExpiry);
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [gstin, setGstin] = useState("");
  const [mode, setMode] = useState<(typeof MODES)[number]["value"]>("upi");
  const [reference, setReference] = useState("");
  const { run, pending } = useAction();
  const router = useRouter();

  const qty = Number(quantity);
  const each = rupeesToPaise(value.trim() || "0") ?? 0;
  const valid = Number.isInteger(qty) && qty >= 1 && qty <= 500 && each >= 100;

  return (
    <form
      className="grid gap-4 rounded-xl border bg-card p-3 sm:p-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (!valid) return;
        run(
          () =>
            sellVouchersAction({
              client_uuid: clientUuid,
              outlet_id: outletId,
              quantity: qty,
              value_paise: each,
              expires_on: expires || null,
              customer: { name, phone, gstin },
              mode,
              reference,
            }),
          {
            success: (r) => `Receipt ${r.receipt_number}: vouchers ready to print`,
            onSuccess: (r) => {
              setClientUuid(newClientUuid());
              router.push(`/app/trade/vouchers/${r.sale_id}`);
            },
          },
        );
      }}
    >
      <h2 className="text-base font-semibold">Sell vouchers</h2>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="How many" htmlFor="gv-qty">
          <Input id="gv-qty" inputMode="numeric" value={quantity} onChange={(e) => setQuantity(e.target.value)} className="h-10" />
        </Field>
        <Field label="Worth each (₹)" htmlFor="gv-value">
          <MoneyInput id="gv-value" value={value} onChange={(e) => setValue(e.target.value)} className="h-10 text-right" />
        </Field>
        <Field label="Good till" htmlFor="gv-expiry">
          <Input id="gv-expiry" type="date" value={expires} onChange={(e) => setExpires(e.target.value)} className="h-10" />
        </Field>
      </div>
      <div className="flex flex-wrap gap-1.5" aria-label="Common values">
        {VALUES.map((v) => (
          <Button key={v} type="button" size="sm" variant={value === String(v) ? "default" : "outline"} onClick={() => setValue(String(v))}>
            ₹{v.toLocaleString("en-IN")}
          </Button>
        ))}
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Bought by (optional)" htmlFor="gv-name">
          <Input id="gv-name" maxLength={150} value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="Mobile (optional)" htmlFor="gv-phone">
          <Input id="gv-phone" inputMode="tel" maxLength={15} value={phone} onChange={(e) => setPhone(e.target.value)} />
        </Field>
        <Field label="Company GSTIN (optional)" htmlFor="gv-gstin">
          <Input id="gv-gstin" maxLength={15} className="uppercase" value={gstin} onChange={(e) => setGstin(e.target.value)} />
        </Field>
      </div>
      <div className="grid gap-1.5">
        <span className="text-sm font-medium">Paid by</span>
        <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Paid by">
          {MODES.map((m) => (
            <button
              key={m.value}
              type="button"
              role="radio"
              aria-checked={mode === m.value}
              onClick={() => setMode(m.value)}
              className={cn("h-10 rounded-full border px-4 text-sm font-medium", mode === m.value ? "border-navy bg-navy text-white" : "bg-card hover:bg-muted")}
            >
              {m.label}
            </button>
          ))}
        </div>
        {mode !== "cash" ? <Input aria-label="Reference (optional)" placeholder="UTR / reference (optional)" maxLength={100} value={reference} onChange={(e) => setReference(e.target.value)} /> : null}
      </div>
      <p className="text-xs text-muted-foreground">No GST now: tax is charged on what is bought with the voucher (CBIC Circular 243/37/2024). The receipt is not a tax invoice.</p>
      <Button type="submit" size="lg" className="h-11" disabled={pending || !valid}>
        {valid ? `Take ${formatINR(qty * each)} · make ${qty} voucher${qty === 1 ? "" : "s"}` : "Enter how many and the value"}
      </Button>
    </form>
  );
}
