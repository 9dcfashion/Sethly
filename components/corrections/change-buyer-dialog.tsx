"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AlertTriangle, ArrowRightLeft, CheckCircle2, Loader2, MessageCircle, Search, ShieldCheck, UserRound, X } from "lucide-react";
import { toast } from "sonner";
import { useApproval } from "@/components/approvals/ask-manager-dialog";
import { sendKhataWhatsApp } from "@/components/khata/use-khata-share";
import { Field } from "@/components/shared/field";
import { SubmitButton } from "@/components/shared/submit-button";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { searchCustomersAction } from "@/app/app/pos/actions";
import { reissueAction, reissuePlanAction } from "@/lib/corrections/actions";
import { addedToKhataMessage, removedFromKhataMessage } from "@/lib/corrections/messages";
import type { ReissuePlan, ReissueResult } from "@/lib/corrections/types";
import { formatMobile, stateLabel, validateGstin } from "@/lib/gst";
import { formatINR } from "@/lib/money";
import type { PosCustomer } from "@/lib/pos/types";
import { cn } from "@/lib/utils";

export interface ChangeBuyerProps {
  invoiceId: string;
  invoiceNumber: string;
  invoiceDate: string;
  outletId: string;
  totalPaise: number;
  shopName: string;
  current: { customerId: string | null; name: string | null; gstin: string | null; phone: string | null; supplyType: "b2b" | "b2c" };
  /** A khata bill: the button says "Move to another customer". */
  khata: boolean;
  canSearchCustomers: boolean;
  /** D28: a bill of supply under composition: the new bill is a bill of supply too (no GST bill for the buyer). */
  billOfSupply?: boolean;
}

const REASONS = ["Wrong GSTIN", "Wrong customer", "Wants a GST bill (B2B)", "Name or address wrong"] as const;
/** Under composition there is no GST bill to give: the chip says what really changes. */
const BOS_REASONS = ["Wrong GSTIN", "Wrong customer", "Add the buyer's GSTIN", "Name or address wrong"] as const;

function defaultReason(p: ChangeBuyerProps): string {
  if (p.khata) return "Wrong customer";
  if (p.billOfSupply) return p.current.supplyType === "b2b" ? "Wrong GSTIN" : "Add the buyer's GSTIN";
  return p.current.supplyType === "b2b" ? "Wrong GSTIN" : "Wants a GST bill (B2B)";
}

/** Customer lookup: name, phone or GSTIN; several matches never pre-pick one (two "Ramesh"es). */
function CustomerSearch({ onPick }: { onPick: (c: PosCustomer) => void }) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<PosCustomer[] | null>(null);
  const [busy, setBusy] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latest = useRef(0);
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);

  function search(text: string) {
    setQuery(text);
    if (timer.current) clearTimeout(timer.current);
    const term = text.trim();
    const n = ++latest.current;
    if (term.length < 2) {
      setResults(null);
      setBusy(false);
      return;
    }
    setBusy(true);
    timer.current = setTimeout(async () => {
      const r = await searchCustomersAction(term);
      if (n !== latest.current) return;
      setBusy(false);
      setResults(r.ok ? r.data : []);
    }, 250);
  }

  return (
    <div className="grid gap-2">
      <div className="relative">
        <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
        <Input
          autoFocus
          value={query}
          onChange={(e) => search(e.target.value)}
          placeholder="Customer name, phone or GSTIN"
          className="pl-9"
          aria-label="Find the customer"
          onKeyDown={(e) => {
            if (e.key === "Enter" && results?.length === 1) {
              e.preventDefault();
              onPick(results[0]);
            }
          }}
        />
        {busy ? <Loader2 className="absolute top-1/2 right-3 size-4 -translate-y-1/2 animate-spin text-muted-foreground" aria-hidden /> : null}
      </div>
      {results && results.length === 0 ? <p className="text-sm text-muted-foreground">No customer found. Type the GSTIN below instead.</p> : null}
      {results && results.length > 0 ? (
        <ul className="max-h-52 divide-y overflow-y-auto rounded-lg border">
          {results.map((c) => (
            <li key={c.id}>
              <button type="button" className="flex w-full items-start gap-2 px-3 py-2 text-left text-sm hover:bg-muted focus-visible:bg-muted" onClick={() => onPick(c)}>
                <UserRound className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
                <span className="min-w-0">
                  <span className="block font-medium">{c.name}</span>
                  <span className="block text-xs text-muted-foreground tabular">
                    {[c.phone ? formatMobile(c.phone) : null, c.gstin, c.gstin ? stateLabel(c.gstin.slice(0, 2)) : null].filter(Boolean).join(" · ")}
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function Summary({ plan, buyerName }: { plan: ReissuePlan; buyerName: string }) {
  return (
    <ul className="grid gap-1.5 rounded-lg bg-muted px-3 py-2 text-sm">
      {plan.paid_paise > 0 ? <li>{formatINR(plan.paid_paise)} already paid moves to the new bill. Nothing is charged again.</li> : null}
      {plan.due_paise > 0 ? (
        <li>
          {formatINR(plan.due_paise)} unpaid goes on {buyerName || "the new customer"}&apos;s khata
          {plan.khata ? ` (${formatINR(plan.khata.balance_paise)} now → ${formatINR(plan.khata.after_paise)})` : ""}.
        </li>
      ) : null}
      {plan.khata?.over ? (
        <li className="flex items-start gap-1.5 font-medium text-amber-800">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
          Over the limit of {formatINR(plan.khata.limit_paise ?? 0)} by {formatINR(plan.khata.after_paise - (plan.khata.limit_paise ?? 0))}. Saving allows it; your name is logged.
        </li>
      ) : null}
      <li className="text-muted-foreground">Same items, prices, shares and discounts. Place of supply and tax stay as they are.</li>
      {plan.irn ? (
        <li className="text-muted-foreground">
          {plan.irn.within_24h
            ? "This bill has an e-invoice IRN: after this, cancel it on the IRP (within 24 hours of its making) and get an IRN for the new bill."
            : "Its IRN is more than 24 hours old, so it stays; the credit note and the new bill need their own e-invoices."}
        </li>
      ) : null}
      {plan.earlier_month_open ? (
        <li className="text-amber-800">
          {plan.month_label} is not locked. If its GSTR-1 is already filed, lock it first (Reports &gt; GST returns): the fix is then a credit note.
        </li>
      ) : null}
      {plan.needs_approval ? (
        <li className="flex items-start gap-1.5">
          <ShieldCheck className="mt-0.5 size-4 shrink-0" aria-hidden />
          {plan.day_closed ? "This day has been closed: a manager approves with their PIN on this screen." : "A manager approves this with their PIN on this screen."}
        </li>
      ) : null}
    </ul>
  );
}

export function ChangeBuyerDialog(props: ChangeBuyerProps) {
  const router = useRouter();
  const approval = useApproval();
  const [open, setOpen] = useState(false);
  const [plan, setPlan] = useState<ReissuePlan | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);
  const [picked, setPicked] = useState<PosCustomer | null>(null);
  const [typing, setTyping] = useState(!props.canSearchCustomers);
  const [gstin, setGstin] = useState("");
  const [name, setName] = useState("");
  const [address, setAddress] = useState("");
  const [reason, setReason] = useState(defaultReason(props));
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<ReissueResult | null>(null);
  const clientUuid = useRef<string>("");

  const label = props.khata ? "Move to another customer" : "Change buyer";

  async function loadPlan(customerId: string | null) {
    const r = await reissuePlanAction({ invoice_id: props.invoiceId, customer_id: customerId });
    if (r.ok) {
      setPlan(r.data);
      setPlanError(null);
    } else setPlanError(r.error);
  }

  function reset(next: boolean) {
    if (pending) return;
    setOpen(next);
    if (next) {
      clientUuid.current = crypto.randomUUID();
      setPlan(null);
      setPicked(null);
      setTyping(!props.canSearchCustomers);
      setGstin("");
      setName("");
      setAddress("");
      setReason(defaultReason(props));
      setError(null);
      setResult(null);
      void loadPlan(null);
    } else if (result) {
      router.refresh();
    }
  }

  function pick(c: PosCustomer) {
    setPicked(c);
    setGstin(c.gstin ?? "");
    setName(c.name);
    setError(null);
    void loadPlan(c.id);
  }

  const gstinCheck = gstin.trim() ? validateGstin(gstin) : null;
  const buyerName = picked?.name ?? name.trim();

  async function submit(approvalId: string | null = null) {
    setError(null);
    if (!picked && !gstin.trim() && !name.trim()) return setError("Pick the customer, or type the buyer's GSTIN and name");
    if (gstinCheck && !gstinCheck.valid) return setError(gstinCheck.message ?? "Check the GSTIN");
    if (gstin.trim() && !buyerName) return setError("Enter the buyer's name (as on their GST registration)");
    if (reason.trim().length < 3) return setError("Say why, in a few words");
    if (plan?.needs_approval && !approvalId) return void askManager();
    setPending(true);
    const buyer: Record<string, string> = {};
    if (gstin.trim() && gstin.trim().toUpperCase() !== (picked?.gstin ?? "")) buyer.gstin = gstin.trim();
    if (!picked) {
      if (name.trim()) buyer.name = name.trim();
      if (address.trim()) buyer.address = address.trim();
    }
    const r = await reissueAction({
      invoice_id: props.invoiceId,
      client_uuid: clientUuid.current,
      reason: reason.trim(),
      customer_id: picked?.id ?? null,
      buyer,
      approval_id: approvalId,
    }).catch(() => null);
    setPending(false);
    if (!r) return setError("Could not reach the server. Check your connection and try again.");
    if (!r.ok) return setError(r.error);
    if (!r.data.done) {
      if (approvalId) return setError(r.data.message);
      return void askManager();
    }
    setResult(r.data.result);
    toast.success(`New bill ${r.data.result.new_invoice_number} made`);
  }

  async function askManager() {
    const granted = await approval.request("cancel_bill", {
      outletId: props.outletId,
      reason: reason.trim(),
      amountPaise: props.totalPaise,
      documentType: "bill",
      documentId: props.invoiceId,
      documentLabel: props.invoiceNumber,
      summary: `Change the buyer of bill ${props.invoiceNumber} (${formatINR(props.totalPaise)}) to ${buyerName || "another buyer"}: it is cancelled and made again, the payment moves.`,
    });
    if (granted) await submit(granted.id);
  }

  return (
    <Dialog open={open} onOpenChange={reset}>
      <DialogTrigger asChild>
        <Button variant="outline">
          <ArrowRightLeft aria-hidden /> {label}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[92dvh] overflow-y-auto sm:max-w-lg">
        {result ? (
          <>
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <CheckCircle2 className="size-5 text-emerald-600" aria-hidden /> New bill {result.new_invoice_number}
              </DialogTitle>
              <DialogDescription>
                {result.method === "cancel"
                  ? `${props.invoiceNumber} is cancelled (its number stays in the series) and the same items are on ${result.new_invoice_number} for ${buyerName || "the new buyer"}.`
                  : `${props.invoiceNumber} has credit note ${result.credit_note_number} for the full amount, which pays ${result.new_invoice_number} for ${buyerName || "the new buyer"}.`}
              </DialogDescription>
            </DialogHeader>
            <ul className="grid gap-1.5 text-sm">
              {result.moved_paise > 0 ? <li>{formatINR(result.moved_paise)} already paid moved to the new bill. Nothing was charged again.</li> : null}
              {result.due_paise > 0 ? <li>{formatINR(result.due_paise)} is on {buyerName}&apos;s khata now.</li> : null}
              {result.over_limit ? (
                <li className="text-amber-800">
                  {buyerName} is {formatINR(result.over_limit.over_paise)} over the limit of {formatINR(result.over_limit.limit_paise)}. Allowed by you (logged).
                </li>
              ) : null}
              {result.irn_cancel_due ? (
                <li className="font-medium text-amber-800">Cancel the old bill&apos;s IRN on the IRP within 24 hours, then tap &quot;Mark IRN cancelled&quot; on the new bill.</li>
              ) : null}
            </ul>
            <div className="grid gap-2">
              {props.current.customerId && result.new_customer_id !== props.current.customerId ? (
                <Button
                  variant="outline"
                  onClick={() =>
                    void sendKhataWhatsApp({
                      customerId: props.current.customerId!,
                      phone: props.current.phone,
                      text: (link) =>
                        removedFromKhataMessage({
                          shopName: props.shopName,
                          customerName: props.current.name,
                          invoiceNumber: props.invoiceNumber,
                          invoiceDate: props.invoiceDate,
                          totalPaise: props.totalPaise,
                          link,
                        }),
                    })
                  }
                >
                  <MessageCircle aria-hidden /> Send correction to {props.current.name || "the first customer"}
                </Button>
              ) : null}
              {result.new_customer_id ? (
                <Button
                  variant="outline"
                  onClick={() =>
                    void sendKhataWhatsApp({
                      customerId: result.new_customer_id!,
                      phone: picked?.phone ?? null,
                      text: (link) =>
                        addedToKhataMessage({
                          shopName: props.shopName,
                          customerName: buyerName,
                          invoiceNumber: props.invoiceNumber,
                          invoiceDate: props.invoiceDate,
                          totalPaise: props.totalPaise,
                          newInvoiceNumber: result.new_invoice_number,
                          gstin: gstin.trim().toUpperCase() || picked?.gstin || null,
                          link,
                        }),
                    })
                  }
                >
                  <MessageCircle aria-hidden /> Send the bill to {buyerName}
                </Button>
              ) : null}
            </div>
            <DialogFooter>
              <Button asChild>
                <Link href={`/app/sales/${result.new_invoice_id}`} onClick={() => setOpen(false)}>
                  Open {result.new_invoice_number}
                </Link>
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>
                {label}: {props.invoiceNumber}
              </DialogTitle>
              <DialogDescription>
                {plan ? plan.why : planError ? planError : "Checking the bill…"}
              </DialogDescription>
            </DialogHeader>
            {plan?.blocked ? (
              <>
                <p className="text-sm text-destructive" role="alert">
                  {plan.blocked}
                </p>
                <DialogFooter>
                  <Button variant="outline" onClick={() => setOpen(false)}>
                    Close
                  </Button>
                </DialogFooter>
              </>
            ) : (
              <form
                noValidate
                className="grid gap-4"
                onSubmit={(e) => {
                  e.preventDefault();
                  void submit();
                }}
              >
                <p className="text-sm text-muted-foreground">
                  Now: <span className="font-medium text-foreground">{props.current.name || "Walk-in customer"}</span>
                  {props.current.gstin ? ` · ${props.current.gstin}` : ""}
                </p>
                {picked ? (
                  <div className="flex items-start gap-2 rounded-lg border p-3 text-sm">
                    <UserRound className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
                    <div className="min-w-0 flex-1">
                      <p className="font-medium">{picked.name}</p>
                      <p className="text-xs text-muted-foreground tabular">{[picked.phone ? formatMobile(picked.phone) : null, picked.gstin].filter(Boolean).join(" · ") || "No GSTIN on record"}</p>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label="Pick someone else"
                      onClick={() => {
                        setPicked(null);
                        setGstin("");
                        setName("");
                        void loadPlan(null);
                      }}
                    >
                      <X aria-hidden />
                    </Button>
                  </div>
                ) : !typing ? (
                  <>
                    <CustomerSearch onPick={pick} />
                    <button type="button" className="justify-self-start text-sm font-medium text-primary underline-offset-4 hover:underline" onClick={() => setTyping(true)}>
                      Not in the list? Type the GSTIN and name
                    </button>
                  </>
                ) : null}
                {picked || typing ? (
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field
                      label="Buyer's GSTIN"
                      htmlFor="cb-gstin"
                      error={gstinCheck && !gstinCheck.valid ? gstinCheck.message : null}
                      hint={gstinCheck?.valid ? `${stateLabel(gstin.trim().slice(0, 2))}: a B2B bill` : picked ? "Leave empty for a bill without GST details (B2C)" : "Empty: B2C bill"}
                    >
                      <Input id="cb-gstin" value={gstin} maxLength={15} autoCapitalize="characters" onChange={(e) => setGstin(e.target.value.toUpperCase())} className="tabular" />
                    </Field>
                    {!picked ? (
                      <Field label="Name (as on the GST registration)" htmlFor="cb-name">
                        <Input id="cb-name" value={name} maxLength={150} onChange={(e) => setName(e.target.value)} />
                      </Field>
                    ) : null}
                    {!picked ? (
                      <Field label="Address" htmlFor="cb-address" hint="Needed on a B2B bill and its e-invoice" className="sm:col-span-2">
                        <Input id="cb-address" value={address} maxLength={200} onChange={(e) => setAddress(e.target.value)} />
                      </Field>
                    ) : null}
                  </div>
                ) : null}
                <div className="grid gap-2">
                  <p className="text-sm font-medium">Why</p>
                  <div className="flex flex-wrap gap-2">
                    {(props.billOfSupply ? BOS_REASONS : REASONS).map((r) => (
                      <button
                        key={r}
                        type="button"
                        onClick={() => setReason(r)}
                        className={cn(
                          "rounded-full border px-3 py-1.5 text-sm",
                          reason === r ? "border-primary bg-primary text-primary-foreground" : "hover:bg-muted",
                        )}
                        aria-pressed={reason === r}
                      >
                        {r}
                      </button>
                    ))}
                  </div>
                  <Input value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} aria-label="Reason" />
                </div>
                {plan ? <Summary plan={plan} buyerName={buyerName} /> : null}
                {props.billOfSupply ? (
                  <p className="text-sm text-muted-foreground">
                    Under the composition scheme the new bill is a bill of supply too: no GST is shown and the buyer gets no input tax credit.
                  </p>
                ) : null}
                {error ? (
                  <p className="text-sm text-destructive" role="alert">
                    {error}
                  </p>
                ) : null}
                <DialogFooter>
                  <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={pending}>
                    Keep as it is
                  </Button>
                  <SubmitButton pending={pending} pendingText="Making the new bill…" disabled={!plan}>
                    {plan?.method === "credit_note" ? "Credit note & new bill" : "Cancel & make new bill"}
                  </SubmitButton>
                </DialogFooter>
              </form>
            )}
          </>
        )}
        {approval.dialog}
      </DialogContent>
    </Dialog>
  );
}
