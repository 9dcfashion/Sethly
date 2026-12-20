"use client";

import { useMemo, useState } from "react";
import { BadgePercent, Trash2, Truck } from "lucide-react";
import { Field, MoneyInput } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { addLandedCostAction, cancelLandedCostAction, recordRateCreditAction } from "@/lib/purchases/extras-actions";
import { rateCreditTax, rateCutPaise } from "@/lib/purchases/extras-schema";
import { formatINR, formatQty, paiseToRupees, rupeesToPaise } from "@/lib/money";
import { newClientUuid as newUuid } from "@/lib/pos/uuid";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";

export interface RateLine {
  id: string;
  description: string;
  unitCode: string;
  /** Billed − short: what the new rate can be for. */
  keptQty: number;
  /** Rate per unit before GST, as billed (after the line discount). */
  ratePaise: number;
  gstRate: number;
}

/**
 * The supplier's rate-difference credit note (D27): type the new rate on the lines it changed, the
 * credit note number and date. One screen; the GST and the total are worked out as you type.
 */
export function RateCreditDialog({ billId, lines, interState, today }: { billId: string; lines: RateLine[]; interState: boolean; today: string }) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [clientUuid, setClientUuid] = useState(newUuid);
  const [no, setNo] = useState("");
  const [date, setDate] = useState(today);
  const [rates, setRates] = useState<Record<string, string>>({});
  const [qtys, setQtys] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string[]>>({});

  const picked = useMemo(
    () =>
      lines
        .map((l) => {
          const cut = rateCutPaise(l.ratePaise, rupeesToPaise(rates[l.id] ?? ""));
          const qty = Number(qtys[l.id] ?? l.keptQty);
          if (cut === null || !(qty > 0)) return null;
          const taxable = Math.round(qty * cut);
          const tax = rateCreditTax(taxable, l.gstRate, interState);
          return { line: l, cut, qty, taxable, total: taxable + tax.cgst + tax.sgst + tax.igst };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null),
    [lines, rates, qtys, interState],
  );
  const total = picked.reduce((a, p) => a + p.total, 0);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setClientUuid(newUuid());
      }}
    >
      <DialogTrigger asChild>
        <Button variant="outline">
          <BadgePercent aria-hidden /> Rate cut by supplier
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Supplier&apos;s rate-difference credit note</DialogTitle>
          <DialogDescription>Type the new rate on the items it is for. Stock does not change; the bill stays as it is.</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            run(
              () =>
                recordRateCreditAction({
                  client_uuid: clientUuid,
                  purchase_bill_id: billId,
                  vendor_credit_note_no: no,
                  vendor_credit_note_date: date,
                  items: picked.map((p) => ({ purchase_bill_item_id: p.line.id, quantity: String(p.qty), rate_cut_paise: p.cut })),
                }),
              {
                success: (r) => `Credit note recorded: ${formatINR(r.total_paise)} less to pay`,
                onSuccess: () => {
                  setOpen(false);
                  setRates({});
                  setQtys({});
                  setNo("");
                  router.refresh();
                },
                onError: (_e, fe) => setErrors(fe ?? {}),
              },
            );
          }}
        >
          <ul className="grid gap-2">
            {lines.map((l) => (
              <li key={l.id} className="rounded-lg border p-2">
                <p className="text-sm font-medium">{l.description}</p>
                <p className="text-xs text-muted-foreground">
                  Billed at {formatINR(l.ratePaise)} per {l.unitCode} before GST · {formatQty(l.keptQty)} {l.unitCode}
                </p>
                <div className="mt-2 grid grid-cols-2 gap-2">
                  <Field label="New rate (before GST)" htmlFor={`rate-${l.id}`}>
                    <MoneyInput
                      id={`rate-${l.id}`}
                      className="h-11"
                      placeholder={paiseToRupees(l.ratePaise)}
                      value={rates[l.id] ?? ""}
                      onChange={(e) => setRates((r) => ({ ...r, [l.id]: e.target.value }))}
                    />
                  </Field>
                  <Field label={`For how many ${l.unitCode}`} htmlFor={`qty-${l.id}`}>
                    <Input
                      id={`qty-${l.id}`}
                      inputMode="decimal"
                      className="h-11 tabular"
                      value={qtys[l.id] ?? String(l.keptQty)}
                      onChange={(e) => setQtys((q) => ({ ...q, [l.id]: e.target.value }))}
                    />
                  </Field>
                </div>
              </li>
            ))}
          </ul>
          <div className="grid grid-cols-2 gap-2">
            <Field label="Credit note number" htmlFor="rc-no" error={errors.vendor_credit_note_no?.[0]}>
              <Input id="rc-no" value={no} onChange={(e) => setNo(e.target.value)} maxLength={50} autoComplete="off" className="h-11" />
            </Field>
            <Field label="Date on it" htmlFor="rc-date" error={errors.vendor_credit_note_date?.[0]}>
              <Input id="rc-date" type="date" value={date} max={today} onChange={(e) => setDate(e.target.value)} className="h-11" />
            </Field>
          </div>
          <p className="text-sm" role="status">
            {picked.length > 0 ? (
              <>
                Credit with GST: <span className="tabular font-semibold">{formatINR(total)}</span> · the GST on it comes off your input credit
              </>
            ) : (
              "Type a new rate below the billed one."
            )}
          </p>
          <DialogFooter>
            <Button type="submit" className="h-11" disabled={pending || picked.length === 0 || !no.trim()}>
              Save credit note
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Courier / freight for this delivery: spread over the goods kept, so each item's cost includes it. */
export function LandedCostDialog({ billId }: { billId: string }) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [clientUuid, setClientUuid] = useState(newUuid);
  const [amount, setAmount] = useState("");
  const [description, setDescription] = useState("Courier");
  const paise = rupeesToPaise(amount);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setClientUuid(newUuid());
      }}
    >
      <DialogTrigger asChild>
        <Button variant="outline">
          <Truck aria-hidden /> Courier / freight
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Add courier or freight to the cost</DialogTitle>
          <DialogDescription>
            The amount before GST is shared over the items kept, by their value. Enter the courier bill itself as an expense for its GST.
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (!paise || paise <= 0) return;
            run(() => addLandedCostAction({ client_uuid: clientUuid, purchase_bill_id: billId, amount_paise: paise, description }), {
              success: "Added to the cost of the items",
              onSuccess: () => {
                setOpen(false);
                setAmount("");
                router.refresh();
              },
            });
          }}
        >
          <Field label="Amount (before GST)" htmlFor="lc-amount">
            <MoneyInput id="lc-amount" className="h-11" value={amount} onChange={(e) => setAmount(e.target.value)} autoFocus />
          </Field>
          <Field label="What it is" htmlFor="lc-desc">
            <Input id="lc-desc" className="h-11" maxLength={120} value={description} onChange={(e) => setDescription(e.target.value)} />
          </Field>
          <DialogFooter>
            <Button type="submit" className="h-11" disabled={pending || !paise || paise <= 0}>
              Add to cost
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function RemoveLandedCostButton({ id, billId }: { id: string; billId: string }) {
  const router = useRouter();
  const { run, pending } = useAction();
  return (
    <Button
      variant="ghost"
      size="icon"
      className="size-10 text-muted-foreground"
      aria-label="Remove this charge"
      disabled={pending}
      onClick={() =>
        run(() => cancelLandedCostAction({ id, purchase_bill_id: billId, reason: "Removed from the bill page" }), {
          success: "Charge removed",
          onSuccess: () => router.refresh(),
        })
      }
    >
      <Trash2 className="size-4" aria-hidden />
    </Button>
  );
}
