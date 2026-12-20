"use client";

import Link from "next/link";
import { useState } from "react";
import { CheckCircle2, Loader2, Plus, RotateCcw, Trash2, Wallet } from "lucide-react";
import { EmptyState } from "@/components/shared/empty-state";
import { Field, NativeSelect } from "@/components/shared/field";
import { StatusBadge } from "@/components/shared/status-badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  deletePayoutAction,
  enteredTwiceAction,
  payoutOrdersAction,
  refundChannelBillAction,
  savePayoutAction,
  settleClaimAction,
  settlePayoutAction,
} from "@/lib/channels/actions";
import {
  EMPTY_PAYOUT,
  MATCH_LABELS,
  PAYOUT_DEDUCTIONS,
  estimatePayout,
  expectedNet,
  matchFixes,
  matchPayout,
  parseStatementLines,
  payoutDifference,
  payoutFees,
  receivedShare,
  summariseMatch,
  totalDeductions,
  type MatchRow,
  type PayoutAmounts,
} from "@/lib/channels/payout";
import type { OpenClaim } from "@/lib/channels/queries";
import type { ChannelKind, ChannelPayoutRow, PayoutOrder } from "@/lib/channels/types";
import { addDays, formatDate, istDateString } from "@/lib/dates";
import { formatINR, rupeesToPaise } from "@/lib/money";
import { useAction } from "@/lib/use-action";
import { cn } from "@/lib/utils";

type AmountKey = keyof PayoutAmounts;

export interface PayoutChannel {
  id: string;
  name: string;
  kind: ChannelKind;
  commission_percent: number;
  tcs_percent: number;
  tds_percent: number;
  fees_itc: boolean;
}

/** Shipping and TCS are marketplace deductions; a food app's statement has neither. */
const MARKETPLACE_ONLY = new Set<AmountKey>(["shipping_paise", "shipping_gst_paise", "tcs_paise"]);

const fieldsFor = (kind: ChannelKind): Array<{ key: AmountKey; label: string }> => [
  { key: "orders_gross_paise", label: "Orders value (their statement)" },
  ...PAYOUT_DEDUCTIONS.filter((d) => kind === "marketplace" || !MARKETPLACE_ONLY.has(d.key)).map((d) => ({ key: d.key as AmountKey, label: d.label })),
  { key: "compensation_paise", label: "Compensation (cancelled orders)" },
  { key: "net_paid_paise", label: "Received in the bank" },
];

const toPaise = (text: string | undefined) => (text && text.trim() ? (rupeesToPaise(text) ?? 0) : 0);
const toText = (paise: number) => (paise ? String(paise / 100) : "");

export interface PayoutPanelCan {
  /** purchases.create + purchases.post: the fees can be booked as a purchase bill. */
  bookFees: boolean;
  cancelBills: boolean;
  refund: boolean;
}

/**
 * An app's payout checked in one place: type the statement's figures (or
 * paste its order lines), see the net it should have paid, the difference
 * with the bank credit, and every order that is missing, extra or different,
 * each with its one-tap fix. Saving books the app's fees (and their GST) as a
 * purchase bill and keeps the TDS and TCS to claim.
 */
export function PayoutsPanel({
  channels,
  outlets,
  payouts,
  claims = [],
  can = { bookFees: false, cancelBills: false, refund: false },
}: {
  channels: PayoutChannel[];
  outlets: Array<{ id: string; name: string }>;
  payouts: ChannelPayoutRow[];
  claims?: OpenClaim[];
  can?: PayoutPanelCan;
}) {
  const [open, setOpen] = useState(false);
  const names = new Map(channels.map((c) => [c.id, c.name]));
  if (channels.length === 0) return <EmptyState icon={Wallet} title="Add an app first" description="Add Swiggy, Zomato, Amazon or ONDC on the Apps tab; their payouts are checked here." />;

  return (
    <div className="grid gap-5">
      {open ? (
        <PayoutForm channels={channels} outlets={outlets} can={can} onDone={() => setOpen(false)} />
      ) : (
        <div>
          <Button variant="brand" size="lg" onClick={() => setOpen(true)}>
            <Plus aria-hidden />
            Check a payout
          </Button>
        </div>
      )}
      {claims.length > 0 ? <ClaimsList claims={claims} names={names} /> : null}
      {payouts.length === 0 ? (
        <p className="text-sm text-muted-foreground">No payouts recorded yet.</p>
      ) : (
        <ul className="divide-y rounded-xl border bg-card">
          {payouts.map((p) => (
            <PayoutRow key={p.id} payout={p} channel={names.get(p.channel_id) ?? "App"} />
          ))}
        </ul>
      )}
    </div>
  );
}

function PayoutRow({ payout, channel }: { payout: ChannelPayoutRow; channel: string }) {
  const { run, pending } = useAction();
  const diff = payoutDifference(payout);
  const fees = payoutFees(payout);
  const share = receivedShare(payout);
  return (
    <li className="grid gap-1 px-3 py-2.5 text-sm">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <span className="font-semibold">{channel}</span>
        <span className="text-muted-foreground">
          {formatDate(payout.period_from)} to {formatDate(payout.period_to)}
          {payout.reference ? ` · ${payout.reference}` : ""}
        </span>
        <span className="tabular">received {formatINR(payout.net_paid_paise)}</span>
        {diff === 0 ? <StatusBadge tone="green" label="Adds up" /> : <StatusBadge tone="red" label={`${diff > 0 ? "+" : "−"}${formatINR(Math.abs(diff))}`} />}
        <span className="ms-auto flex items-center gap-1">
          {payout.status === "settled" ? (
            <Button size="sm" variant="ghost" disabled={pending} onClick={() => run(() => settlePayoutAction({ payout_id: payout.id, settled: false }), { success: "Opened again" })}>
              <RotateCcw aria-hidden />
              Settled · open again
            </Button>
          ) : (
            <>
              <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => settlePayoutAction({ payout_id: payout.id, settled: true }), { success: "Marked settled" })}>
                <CheckCircle2 aria-hidden />
                Mark settled
              </Button>
              <Button
                size="icon"
                variant="ghost"
                disabled={pending}
                aria-label="Take this payout off (typed wrongly)"
                title="Take this payout off (typed wrongly); its booked fees are cancelled"
                onClick={() => run(() => deletePayoutAction({ payout_id: payout.id }), { success: "Payout taken off" })}
              >
                <Trash2 aria-hidden />
              </Button>
            </>
          )}
        </span>
      </div>
      {/* The channel view for the period: what the app sold, kept and paid. */}
      <p className="tabular text-xs text-muted-foreground">
        Orders {formatINR(payout.orders_gross_paise)} · fees {formatINR(fees.feesPaise)} + GST {formatINR(fees.gstPaise)}
        {payout.tds_paise ? ` · TDS ${formatINR(payout.tds_paise)}` : ""}
        {payout.tcs_paise ? ` · TCS ${formatINR(payout.tcs_paise)}` : ""}
        {share !== null ? ` · received ${share.toFixed(2)}% of the orders` : ""}
        {payout.fee_bill_id ? (
          <>
            {" · "}
            <Link href={`/app/purchases/${payout.fee_bill_id}`} className="text-primary underline-offset-4 hover:underline">
              fees booked
            </Link>
          </>
        ) : fees.feesPaise + fees.gstPaise > 0 ? (
          " · fees not booked"
        ) : null}
      </p>
    </li>
  );
}

function ClaimsList({ claims, names }: { claims: OpenClaim[]; names: Map<string, string> }) {
  const { run, pending } = useAction();
  const [paid, setPaid] = useState<Record<string, string>>({});
  return (
    <section aria-labelledby="claims" className="grid gap-2 rounded-xl border border-amber-200 bg-amber-50/60 p-3">
      <h2 id="claims" className="text-sm font-semibold">
        Claims waiting ({claims.length})
      </h2>
      <ul className="grid gap-2">
        {claims.map((c) => (
          <li key={c.id} className="flex flex-wrap items-center gap-2 text-sm">
            <span className="min-w-0 flex-1">
              <strong>{names.get(c.channel_id) ?? "App"}</strong> order {c.channel_order_ref ?? "—"} ·{" "}
              <Link href={`/app/sales/${c.invoice_id}`} className="text-primary underline-offset-4 hover:underline">
                {c.invoice_number}
              </Link>{" "}
              · credit note {c.credit_note_number} · claim {formatINR(c.claim_paise)}
              {c.condition === "damaged" ? " · damaged item kept aside" : ""}
            </span>
            <Input
              aria-label="Amount paid on the claim"
              inputMode="decimal"
              className="h-9 w-28"
              placeholder={String(c.claim_paise / 100)}
              value={paid[c.id] ?? ""}
              onChange={(e) => setPaid((prev) => ({ ...prev, [c.id]: e.target.value }))}
            />
            <Button
              size="sm"
              variant="outline"
              disabled={pending}
              onClick={() =>
                run(() => settleClaimAction({ refund_id: c.id, status: "paid", paid_paise: toPaise(paid[c.id]) || c.claim_paise, note: null }), { success: "Claim marked paid" })
              }
            >
              Paid
            </Button>
            <Button size="sm" variant="ghost" disabled={pending} onClick={() => run(() => settleClaimAction({ refund_id: c.id, status: "refused", paid_paise: null, note: null }), { success: "Claim marked refused" })}>
              Refused
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function PayoutForm({
  channels,
  outlets,
  can,
  onDone,
}: {
  channels: PayoutChannel[];
  outlets: Array<{ id: string; name: string }>;
  can: PayoutPanelCan;
  onDone: () => void;
}) {
  const save = useAction();
  const check = useAction();
  const fix = useAction();
  const today = istDateString();
  const [channelId, setChannelId] = useState(channels[0].id);
  const [outletId, setOutletId] = useState("");
  const [from, setFrom] = useState(addDays(today, -7));
  const [to, setTo] = useState(addDays(today, -1));
  const [paidOn, setPaidOn] = useState(today);
  const [reference, setReference] = useState("");
  const [feeInvoice, setFeeInvoice] = useState("");
  const [book, setBook] = useState(can.bookFees);
  const [texts, setTexts] = useState<Partial<Record<AmountKey, string>>>({});
  const [paste, setPaste] = useState("");
  const [ours, setOurs] = useState<PayoutOrder[] | null>(null);
  const channel = channels.find((c) => c.id === channelId) ?? channels[0];
  const fields = fieldsFor(channel.kind);

  const amounts: PayoutAmounts = { ...EMPTY_PAYOUT };
  for (const f of fields) amounts[f.key] = toPaise(texts[f.key]);
  const parsed = parseStatementLines(paste);
  const statementGross = parsed.lines.reduce((s, l) => s + l.amountPaise, 0);
  const rows: MatchRow[] | null = ours ? matchPayout(ours, parsed.lines) : null;
  const summary = rows ? summariseMatch(rows) : null;
  const expected = expectedNet(amounts);
  const diff = payoutDifference(amounts);
  const fees = payoutFees(amounts);
  const oursTaxable = ours ? ours.filter((o) => o.status !== "cancelled").reduce((s, o) => s + (o.taxable_paise ?? o.total_paise), 0) : null;

  function setAmount(key: AmountKey, value: string) {
    setTexts((prev) => ({ ...prev, [key]: value }));
  }

  function loadOurs() {
    check.run(() => payoutOrdersAction({ channel_id: channelId, outlet_id: outletId || null, period_from: from, period_to: to }), {
      onSuccess: (list) => setOurs(list),
    });
  }

  function fixRow(row: MatchRow, kind: "entered_twice" | "refunded_by_app") {
    const invoiceId = row.order?.invoice_id;
    if (!invoiceId) return;
    if (kind === "entered_twice") {
      fix.run(() => enteredTwiceAction({ invoice_id: invoiceId }), {
        success: (r) => (r.cancelled ? `Bill for ${row.ref} cancelled` : `Bill for ${row.ref} was too old to cancel: credited in full instead`),
        onSuccess: loadOurs,
      });
    } else {
      fix.run(() => refundChannelBillAction({ invoice_id: invoiceId, condition: "not_returned", reason: `Refunded by ${channel.name} to the customer` }), {
        success: (r) => `Credit note ${r.creditNoteNumber}: refunded by ${channel.name}, nothing paid out`,
        onSuccess: loadOurs,
      });
    }
  }

  return (
    <section aria-labelledby="payout-form" className="grid gap-4 rounded-2xl border-2 border-navy/15 bg-card p-4">
      <h2 id="payout-form" className="text-lg font-bold">
        Check a payout
      </h2>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="App" htmlFor="payout-app">
          <NativeSelect id="payout-app" className="h-11" value={channelId} onChange={(e) => (setChannelId(e.target.value), setOurs(null))}>
            {channels.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </NativeSelect>
        </Field>
        <Field label="Orders from" htmlFor="payout-from">
          <Input id="payout-from" type="date" className="h-11" value={from} onChange={(e) => (setFrom(e.target.value), setOurs(null))} />
        </Field>
        <Field label="to" htmlFor="payout-to">
          <Input id="payout-to" type="date" className="h-11" value={to} onChange={(e) => (setTo(e.target.value), setOurs(null))} />
        </Field>
        {outlets.length > 1 ? (
          <Field label="Outlet" htmlFor="payout-outlet">
            <NativeSelect id="payout-outlet" className="h-11" value={outletId} onChange={(e) => (setOutletId(e.target.value), setOurs(null))}>
              <option value="">Every outlet</option>
              {outlets.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name}
                </option>
              ))}
            </NativeSelect>
          </Field>
        ) : null}
        <Field label="Paid on" htmlFor="payout-paid">
          <Input id="payout-paid" type="date" className="h-11" value={paidOn} onChange={(e) => setPaidOn(e.target.value)} />
        </Field>
        <Field label="Bank reference (UTR)" htmlFor="payout-ref">
          <Input id="payout-ref" maxLength={60} className="h-11" value={reference} onChange={(e) => setReference(e.target.value)} />
        </Field>
      </div>

      <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-4">
        {fields.map((f) => (
          <Field key={f.key} label={`${f.label} (₹)`} htmlFor={`payout-${f.key}`}>
            <Input id={`payout-${f.key}`} inputMode="decimal" className="h-11" value={texts[f.key] ?? ""} onChange={(e) => setAmount(f.key, e.target.value)} />
          </Field>
        ))}
      </div>
      <div className="flex flex-wrap gap-2">
        {statementGross > 0 && !amounts.orders_gross_paise ? (
          <Button type="button" variant="outline" size="sm" onClick={() => setAmount("orders_gross_paise", toText(statementGross))}>
            Use the pasted orders: {formatINR(statementGross)}
          </Button>
        ) : null}
        {amounts.orders_gross_paise > 0 && (channel.commission_percent > 0 || channel.tds_percent > 0 || channel.tcs_percent > 0) ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              const e = estimatePayout({
                ordersPaise: amounts.orders_gross_paise,
                // TDS/TCS are on the app's own figure. Only a marketplace's order value includes GST, so only
                // there our bills' value before GST stands in for it (and only when we found our bills).
                taxablePaise: channel.kind === "marketplace" && oursTaxable ? oursTaxable : null,
                commissionPercent: channel.commission_percent,
                tdsPercent: channel.tds_percent,
                tcsPercent: channel.kind === "marketplace" ? channel.tcs_percent : 0,
              });
              setTexts((prev) => ({
                ...prev,
                commission_paise: toText(e.commission_paise),
                commission_gst_paise: toText(e.commission_gst_paise),
                tds_paise: toText(e.tds_paise),
                ...(channel.kind === "marketplace" ? { tcs_paise: toText(e.tcs_paise) } : {}),
              }));
            }}
          >
            Fill commission {channel.commission_percent}%, its GST, TDS {channel.tds_percent}%
            {channel.kind === "marketplace" && channel.tcs_percent > 0 ? ` and TCS ${channel.tcs_percent}%` : ""}
          </Button>
        ) : null}
      </div>

      <div className="grid gap-1 rounded-xl bg-muted/40 p-3 text-sm sm:max-w-md">
        <Line label="Orders value" value={formatINR(amounts.orders_gross_paise)} />
        <Line label="Deductions" value={`− ${formatINR(totalDeductions(amounts))}`} />
        {amounts.compensation_paise > 0 ? <Line label="Compensation" value={`+ ${formatINR(amounts.compensation_paise)}`} /> : null}
        <Line label="They should pay" value={formatINR(expected)} strong />
        <Line label="Received" value={formatINR(amounts.net_paid_paise)} />
        <p className={cn("font-semibold", diff === 0 ? "text-emerald-700" : "text-red-700")} role="status">
          {diff === 0 ? "The payout adds up: ₹0.00 difference." : diff < 0 ? `${formatINR(-diff)} less than their statement says.` : `${formatINR(diff)} more than their statement says.`}
        </p>
      </div>

      <Field label="Order lines from their statement (optional)" htmlFor="payout-lines" hint="Copy the order number and amount columns from their sheet and paste them here.">
        <Textarea id="payout-lines" rows={5} className="font-mono text-xs" value={paste} onChange={(e) => setPaste(e.target.value)} placeholder={"123456789\t1009.00\n987654321\t640.50"} />
      </Field>
      <p className="text-xs text-muted-foreground">
        {parsed.lines.length} order lines read{parsed.skipped > 0 ? `, ${parsed.skipped} lines skipped (headings or totals)` : ""}.
      </p>

      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" disabled={check.pending} onClick={loadOurs}>
          {check.pending ? <Loader2 className="animate-spin" aria-hidden /> : null}
          Check against our {channel.name} orders
        </Button>
      </div>

      {rows && summary ? (
        <div className="grid gap-2">
          <p className="text-sm">
            Our {channel.name} bills (after returns): <strong>{formatINR(summary.oursPaise)}</strong>
            {parsed.lines.length > 0 ? ` · their lines: ${formatINR(statementGross)}` : ""} · {summary.matched} match
            {summary.differs ? ` · ${summary.differs} differ` : ""}
            {summary.missing ? ` · ${summary.missing} not in their statement` : ""}
            {summary.notOurs ? ` · ${summary.notOurs} not in our orders` : ""}
            {summary.refunded ? ` · ${summary.refunded} refunded by the app` : ""}
            {summary.cancelled ? ` · ${summary.cancelled} cancelled` : ""}
            {summary.compensationPaise ? ` · compensation expected ${formatINR(summary.compensationPaise)}` : ""}
          </p>
          {ours && ours.length === 0 && parsed.lines.length > 0 ? (
            <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900" role="status">
              We found no {channel.name} orders from {formatDate(from)} to {formatDate(to)}. If their statement is for other days, change the dates above and check again.
            </p>
          ) : null}
          <div className="max-h-96 overflow-auto rounded-xl border">
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-muted text-left text-xs text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 font-medium">Order</th>
                  <th className="px-3 py-2 text-right font-medium">Ours</th>
                  <th className="px-3 py-2 text-right font-medium">Theirs</th>
                  <th className="px-3 py-2 font-medium">Check</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {rows
                  .filter((r) => r.status !== "matched")
                  .concat(rows.filter((r) => r.status === "matched"))
                  .map((r, i) => {
                    const fixes = matchFixes(r);
                    const ok = r.status === "matched" || r.status === "cancelled" || r.status === "refunded";
                    return (
                      <tr key={`${r.ref}-${i}`}>
                        <td className="tabular px-3 py-1.5">
                          {r.order?.invoice_id ? (
                            <Link href={`/app/sales/${r.order.invoice_id}`} className="text-primary underline-offset-4 hover:underline">
                              {r.ref}
                            </Link>
                          ) : r.order ? (
                            <Link href={`/app/sales?q=${encodeURIComponent(r.ref)}`} className="text-primary underline-offset-4 hover:underline">
                              {r.ref}
                            </Link>
                          ) : (
                            r.ref
                          )}
                        </td>
                        <td className="tabular px-3 py-1.5 text-right">{r.order ? formatINR(r.oursPaise) : "—"}</td>
                        <td className="tabular px-3 py-1.5 text-right">{r.theirsPaise === null ? "—" : formatINR(r.theirsPaise)}</td>
                        <td className={cn("px-3 py-1.5", ok ? "text-emerald-700" : "font-medium text-red-700")}>
                          <span>{MATCH_LABELS[r.status]}</span>
                          {r.status === "cancelled" && r.order?.cancel_reason ? <span className="ms-1 font-normal text-muted-foreground">({r.order.cancel_reason})</span> : null}
                          <span className="ms-2 inline-flex flex-wrap gap-1 align-middle font-normal">
                            {fixes.includes("add_order") ? (
                              <Link
                                href={
                                  channel.kind === "marketplace"
                                    ? "/app/pos"
                                    : `/app/orders?app=${channel.id}&ref=${encodeURIComponent(r.ref)}`
                                }
                                className="text-primary underline-offset-4 hover:underline"
                              >
                                Add it
                              </Link>
                            ) : null}
                            {fixes.includes("entered_twice") && can.cancelBills ? (
                              <Button type="button" size="sm" variant="outline" className="h-7" disabled={fix.pending} onClick={() => fixRow(r, "entered_twice")}>
                                Entered twice: cancel
                              </Button>
                            ) : null}
                            {fixes.includes("refunded_by_app") && can.refund ? (
                              channel.kind === "marketplace" ? (
                                <Link href={`/app/sales/${r.order?.invoice_id}`} className="text-primary underline-offset-4 hover:underline">
                                  Record return
                                </Link>
                              ) : (
                                <Button type="button" size="sm" variant="outline" className="h-7" disabled={fix.pending} onClick={() => fixRow(r, "refunded_by_app")}>
                                  Refunded by {channel.name}
                                </Button>
                              )
                            ) : null}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                {rows.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="px-3 py-4 text-center text-muted-foreground">
                      No {channel.name} orders in this period.
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

      {fees.feesPaise + fees.gstPaise > 0 ? (
        <div className="grid gap-2 rounded-xl border p-3 text-sm">
          {can.bookFees ? (
            <label htmlFor="payout-book" className="flex cursor-pointer items-start gap-3">
              <Checkbox id="payout-book" checked={book} onCheckedChange={(v) => setBook(v === true)} className="mt-0.5" />
              <span>
                <span className="font-medium">
                  Book {channel.name}&apos;s fees {formatINR(fees.feesPaise)} + GST {formatINR(fees.gstPaise)} as a purchase
                </span>
                <span className="block text-xs text-muted-foreground">
                  {channel.fees_itc
                    ? "The GST on the fees is claimed as input tax (GSTR-3B 4A)."
                    : "The GST on the fees is a cost, not input tax: a restaurant charging 5% cannot claim it."}{" "}
                  Marked paid: {channel.name} kept it from this payout. TDS and TCS are kept on the payout to claim.
                </span>
              </span>
            </label>
          ) : (
            <p className="text-xs text-muted-foreground">Fees and their GST are kept on the payout. Someone with the purchases permission can book them as a purchase.</p>
          )}
          {book && can.bookFees ? (
            <Field label="Their fee invoice number (optional)" htmlFor="payout-fee-no" className="sm:max-w-xs">
              <Input id="payout-fee-no" maxLength={16} className="h-10 uppercase" value={feeInvoice} onChange={(e) => setFeeInvoice(e.target.value.toUpperCase())} />
            </Field>
          ) : null}
        </div>
      ) : null}

      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="outline" disabled={save.pending} onClick={onDone}>
          Close
        </Button>
        <Button
          type="button"
          variant="brand"
          size="lg"
          disabled={save.pending || amounts.net_paid_paise <= 0}
          onClick={() =>
            save.run(
              () =>
                savePayoutAction({
                  channel_id: channelId,
                  outlet_id: outletId || null,
                  period_from: from,
                  period_to: to,
                  paid_on: paidOn || null,
                  reference,
                  ...amounts,
                  fee_invoice_number: feeInvoice || null,
                  book_fees: book && can.bookFees && fees.feesPaise + fees.gstPaise > 0,
                  lines: parsed.lines.map((l) => ({ channel_order_ref: l.ref, amount_paise: l.amountPaise })),
                }),
              {
                success: diff === 0 ? (book && can.bookFees ? "Payout saved: it adds up, fees booked" : "Payout saved: it adds up") : "Payout saved with the difference",
                onSuccess: onDone,
              },
            )
          }
        >
          {save.pending ? <Loader2 className="animate-spin" aria-hidden /> : null}
          Save payout
        </Button>
      </div>
    </section>
  );
}

function Line({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className={cn("flex justify-between gap-3", strong && "font-semibold")}>
      <span>{label}</span>
      <span className="tabular">{value}</span>
    </div>
  );
}
