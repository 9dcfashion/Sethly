"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { FilePenLine } from "lucide-react";
import { Field } from "@/components/shared/field";
import { StateSelect } from "@/components/shared/state-select";
import { SubmitButton } from "@/components/shared/submit-button";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { recordAmendmentAction } from "@/lib/corrections/actions";
import { AMENDMENT_LABELS, type AmendmentKind } from "@/lib/corrections/gst";
import { stateLabel, validateGstin } from "@/lib/gst";
import { formatINR } from "@/lib/money";
import { useAction } from "@/lib/use-action";
import { cn } from "@/lib/utils";

export interface AmendProps {
  invoiceId: string;
  invoiceNumber: string;
  invoiceDateLabel: string;
  monthLabel: string;
  reportMonthLabel: string;
  sellerState: string;
  /** The bill as last reported (the bill, or its latest amendment). */
  current: {
    supplyType: "b2b" | "b2c";
    gstin: string | null;
    name: string | null;
    pos: string;
    interState: boolean;
    igstPaise: number;
    cgstPaise: number;
    sgstPaise: number;
    rates: Array<{ rate: number; taxablePaise: number }>;
  };
}

/** Same taxable value and rate; only the tax head changes (IGST, or CGST + SGST in halves). */
function headsFor(rates: AmendProps["current"]["rates"], inter: boolean) {
  let igst = 0;
  let half = 0;
  for (const r of rates) {
    if (inter) igst += Math.round((r.taxablePaise * r.rate) / 100);
    else half += Math.round((r.taxablePaise * r.rate) / 200);
  }
  return { igst, cgst: half, sgst: half };
}

/**
 * "Correct filed bill": a bill of a filed (locked) month is never edited. The owner records the
 * correction; it goes into this month's GSTR-1 (Table 9A, and Table 10 for a B2C bill made B2B).
 */
export function AmendDialog(props: AmendProps) {
  const router = useRouter();
  const { run, pending } = useAction();
  const kinds: AmendmentKind[] = props.current.supplyType === "b2b" ? ["buyer_gstin", "place_of_supply"] : ["b2c_to_b2b"];
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<AmendmentKind>(kinds[0]);
  const [gstin, setGstin] = useState("");
  const [name, setName] = useState("");
  const [address, setAddress] = useState("");
  const [pos, setPos] = useState(props.sellerState);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);

  const check = gstin.trim() ? validateGstin(gstin) : null;
  const inter = pos !== props.sellerState;
  const heads = headsFor(props.current.rates, inter);

  function submit() {
    setError(null);
    if (kind !== "place_of_supply") {
      if (!check?.valid) return setError(check?.message ?? "Enter the right GSTIN");
      if (!name.trim()) return setError("Enter the buyer's name (as on their GST registration)");
    } else if (!pos || pos === props.current.pos) {
      return setError("Pick the right place of supply");
    }
    run(
      () =>
        recordAmendmentAction({
          invoice_id: props.invoiceId,
          kind,
          gstin: kind === "place_of_supply" ? null : gstin.trim(),
          name: kind === "place_of_supply" ? null : name.trim(),
          address: kind === "place_of_supply" ? null : address.trim() || null,
          place_of_supply_state: kind === "place_of_supply" ? pos : null,
          reason: reason.trim() || AMENDMENT_LABELS[kind],
        }),
      {
        success: `Recorded for ${props.reportMonthLabel}'s GSTR-1`,
        silentError: true,
        onError: (message) => setError(message),
        onSuccess: () => {
          setOpen(false);
          router.refresh();
        },
      },
    );
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (pending) return;
        setOpen(next);
        if (next) {
          setKind(kinds[0]);
          setGstin("");
          setName("");
          setAddress("");
          setPos(props.sellerState);
          setReason("");
          setError(null);
        }
      }}
    >
      <DialogTrigger asChild>
        <Button variant="outline">
          <FilePenLine aria-hidden /> Correct filed bill
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[92dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Correct {props.invoiceNumber}</DialogTitle>
          <DialogDescription>
            {props.monthLabel} is filed, so the bill stays as it is. The correction goes in {props.reportMonthLabel}&apos;s GSTR-1 as an amendment of invoice{" "}
            {props.invoiceNumber} dated {props.invoiceDateLabel}.
          </DialogDescription>
        </DialogHeader>
        <form
          noValidate
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <div className="flex flex-wrap gap-2">
            {kinds.map((k) => (
              <button
                key={k}
                type="button"
                aria-pressed={kind === k}
                onClick={() => setKind(k)}
                className={cn("rounded-full border px-3 py-1.5 text-sm", kind === k ? "border-primary bg-primary text-primary-foreground" : "hover:bg-muted")}
              >
                {AMENDMENT_LABELS[k]}
              </button>
            ))}
          </div>
          {kind === "place_of_supply" ? (
            <>
              <Field label="Right place of supply" htmlFor="am-pos" hint={`On the bill: ${stateLabel(props.current.pos)}`}>
                <StateSelect id="am-pos" variant="supply" value={pos} onChange={(e) => setPos(e.target.value)} />
              </Field>
              <p className="rounded-lg bg-muted px-3 py-2 text-sm tabular">
                {props.current.interState ? `IGST ${formatINR(props.current.igstPaise)}` : `CGST ${formatINR(props.current.cgstPaise)} + SGST ${formatINR(props.current.sgstPaise)}`} →{" "}
                {inter ? `IGST ${formatINR(heads.igst)}` : `CGST ${formatINR(heads.cgst)} + SGST ${formatINR(heads.sgst)}`}. Reported in {props.reportMonthLabel}&apos;s GSTR-3B by tax head.
                {props.current.interState && !inter
                  ? " If your IGST cannot absorb the IGST paid by mistake, claim it back as a refund (section 19 of the IGST Act)."
                  : ""}
              </p>
            </>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Right GSTIN" htmlFor="am-gstin" required error={check && !check.valid ? check.message : null} hint={props.current.gstin ? `On the bill: ${props.current.gstin}` : undefined}>
                <Input id="am-gstin" value={gstin} maxLength={15} onChange={(e) => setGstin(e.target.value.toUpperCase())} className="tabular" />
              </Field>
              <Field label="Name (as on the GST registration)" htmlFor="am-name" required>
                <Input id="am-name" value={name} maxLength={150} onChange={(e) => setName(e.target.value)} />
              </Field>
              <Field label="Address" htmlFor="am-address" className="sm:col-span-2">
                <Input id="am-address" value={address} maxLength={200} onChange={(e) => setAddress(e.target.value)} />
              </Field>
              <p className="text-sm text-muted-foreground sm:col-span-2">No change to the tax. The buyer can take the GST as input tax credit after this month&apos;s return is filed.</p>
            </div>
          )}
          <Field label="What was wrong (optional)" htmlFor="am-reason">
            <Input id="am-reason" value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} placeholder={AMENDMENT_LABELS[kind]} />
          </Field>
          {error ? (
            <p className="text-sm text-destructive" role="alert">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={pending}>
              Close
            </Button>
            <SubmitButton pending={pending} pendingText="Saving…">
              Record correction
            </SubmitButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
