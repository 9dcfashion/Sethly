"use client";

import Link from "next/link";
import { useState } from "react";
import { CheckCircle2, Loader2, Plus, RotateCcw, Wallet } from "lucide-react";
import { EmptyState } from "@/components/shared/empty-state";
import { Field, NativeSelect } from "@/components/shared/field";
import { StatusBadge } from "@/components/shared/status-badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { payoutOrdersAction, savePayoutAction, settlePayoutAction } from "@/lib/channels/actions";
import {
  EMPTY_PAYOUT,
  MATCH_LABELS,
  PAYOUT_DEDUCTIONS,
  estimateDeductions,
  expectedNet,
  matchPayout,
  parseStatementLines,
  payoutDifference,
  summariseMatch,
  totalDeductions,
  type MatchRow,
  type PayoutAmounts,
} from "@/lib/channels/payout";
import type { ChannelPayoutRow, PayoutOrder } from "@/lib/channels/types";
import { addDays, formatDate, istDateString } from "@/lib/dates";
import { formatINR, rupeesToPaise } from "@/lib/money";
import { useAction } from "@/lib/use-action";
import { cn } from "@/lib/utils";

type AmountKey = keyof PayoutAmounts;

const FIELDS: Array<{ key: AmountKey; label: string }> = [
  { key: "orders_gross_paise", label: "Orders value (their statement)" },
  ...PAYOUT_DEDUCTIONS.map((d) => ({ key: d.key as AmountKey, label: d.label })),
  { key: "compensation_paise", label: "Compensation (cancelled orders)" },
  { key: "net_paid_paise", label: "Received in the bank" },
];

const toPaise = (text: string | undefined) => (text && text.trim() ? (rupeesToPaise(text) ?? 0) : 0);
const toText = (paise: number) => (paise ? String(paise / 100) : "");

/**
 * An app's payout checked in one place: type the statement's figures (or
 * paste its order lines), see the net it should have paid, the difference
 * with the bank credit, and every order that is missing, extra or different.
 */
export function PayoutsPanel({
  channels,
  outlets,
  payouts,
}: {
  channels: Array<{ id: string; name: string; commission_percent: number }>;
  outlets: Array<{ id: string; name: string }>;
  payouts: ChannelPayoutRow[];
}) {
  const [open, setOpen] = useState(false);
  const names = new Map(channels.map((c) => [c.id, c.name]));
  if (channels.length === 0) return <EmptyState icon={Wallet} title="Add an app first" description="Add Swiggy or Zomato on the Apps tab; their payouts are checked here." />;

  return (
    <div className="grid gap-5">
      {open ? (
        <PayoutForm channels={channels} outlets={outlets} onDone={() => setOpen(false)} />
      ) : (
        <div>
          <Button variant="brand" size="lg" onClick={() => setOpen(true)}>
            <Plus aria-hidden />
            Check a payout
          </Button>
        </div>
      )}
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
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-1 px-3 py-2.5 text-sm">
      <span className="font-semibold">{channel}</span>
      <span className="text-muted-foreground">
        {formatDate(payout.period_from)} to {formatDate(payout.period_to)}
        {payout.reference ? ` · ${payout.reference}` : ""}
      </span>
      <span className="tabular">received {formatINR(payout.net_paid_paise)}</span>
      {diff === 0 ? <StatusBadge tone="green" label="Adds up" /> : <StatusBadge tone="red" label={`${diff > 0 ? "+" : "−"}${formatINR(Math.abs(diff))}`} />}
      <span className="ms-auto">
        {payout.status === "settled" ? (
          <Button size="sm" variant="ghost" disabled={pending} onClick={() => run(() => settlePayoutAction({ payout_id: payout.id, settled: false }), { success: "Opened again" })}>
            <RotateCcw aria-hidden />
            Settled · open again
          </Button>
        ) : (
          <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => settlePayoutAction({ payout_id: payout.id, settled: true }), { success: "Marked settled" })}>
            <CheckCircle2 aria-hidden />
            Mark settled
          </Button>
        )}
      </span>
    </li>
  );
}

function PayoutForm({
  channels,
  outlets,
  onDone,
}: {
  channels: Array<{ id: string; name: string; commission_percent: number }>;
  outlets: Array<{ id: string; name: string }>;
  onDone: () => void;
}) {
  const save = useAction();
  const check = useAction();
  const today = istDateString();
  const [channelId, setChannelId] = useState(channels[0].id);
  const [outletId, setOutletId] = useState("");
  const [from, setFrom] = useState(addDays(today, -7));
  const [to, setTo] = useState(addDays(today, -1));
  const [paidOn, setPaidOn] = useState(today);
  const [reference, setReference] = useState("");
  const [texts, setTexts] = useState<Partial<Record<AmountKey, string>>>({});
  const [paste, setPaste] = useState("");
  const [ours, setOurs] = useState<PayoutOrder[] | null>(null);
  const channel = channels.find((c) => c.id === channelId) ?? channels[0];

  const amounts: PayoutAmounts = { ...EMPTY_PAYOUT };
  for (const f of FIELDS) amounts[f.key] = toPaise(texts[f.key]);
  const parsed = parseStatementLines(paste);
  const statementGross = parsed.lines.reduce((s, l) => s + l.amountPaise, 0);
  const rows: MatchRow[] | null = ours ? matchPayout(ours, parsed.lines) : null;
  const summary = rows ? summariseMatch(rows) : null;
  const expected = expectedNet(amounts);
  const diff = payoutDifference(amounts);

  function setAmount(key: AmountKey, value: string) {
    setTexts((prev) => ({ ...prev, [key]: value }));
  }

  function loadOurs() {
    check.run(() => payoutOrdersAction({ channel_id: channelId, outlet_id: outletId || null, period_from: from, period_to: to }), {
      onSuccess: (list) => setOurs(list),
    });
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
        {FIELDS.map((f) => (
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
        {amounts.orders_gross_paise > 0 && channel.commission_percent > 0 ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              const e = estimateDeductions(amounts.orders_gross_paise, channel.commission_percent);
              setTexts((prev) => ({ ...prev, commission_paise: toText(e.commission_paise), commission_gst_paise: toText(e.commission_gst_paise), tds_paise: toText(e.tds_paise) }));
            }}
          >
            Fill commission {channel.commission_percent}%, its GST and TDS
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
          {diff === 0 ? "The payout adds up." : diff < 0 ? `${formatINR(-diff)} less than their statement says.` : `${formatINR(diff)} more than their statement says.`}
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
            Our {channel.name} bills: <strong>{formatINR(summary.oursPaise)}</strong>
            {parsed.lines.length > 0 ? ` · their lines: ${formatINR(statementGross)}` : ""} · {summary.matched} match
            {summary.differs ? ` · ${summary.differs} differ` : ""}
            {summary.missing ? ` · ${summary.missing} not in their statement` : ""}
            {summary.notOurs ? ` · ${summary.notOurs} not in our orders` : ""}
            {summary.compensationPaise ? ` · compensation expected ${formatINR(summary.compensationPaise)}` : ""}
          </p>
          <div className="max-h-80 overflow-auto rounded-xl border">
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
                  .map((r, i) => (
                    <tr key={`${r.ref}-${i}`}>
                      <td className="tabular px-3 py-1.5">
                        {/* Our bill for it (to cancel a duplicate or note a refund): the app number finds it in Sales. */}
                        {r.order ? (
                          <Link href={`/app/sales?q=${encodeURIComponent(r.ref)}`} className="text-primary underline-offset-4 hover:underline">
                            {r.ref}
                          </Link>
                        ) : (
                          r.ref
                        )}
                      </td>
                      <td className="tabular px-3 py-1.5 text-right">{r.order ? formatINR(r.oursPaise) : "—"}</td>
                      <td className="tabular px-3 py-1.5 text-right">{r.theirsPaise === null ? "—" : formatINR(r.theirsPaise)}</td>
                      <td className={cn("px-3 py-1.5", r.status === "matched" ? "text-emerald-700" : "font-medium text-red-700")}>
                        {MATCH_LABELS[r.status]}
                        {r.status === "not_ours" ? (
                          <Link href={`/app/orders?app=${channel.id}&ref=${encodeURIComponent(r.ref)}`} className="ms-2 font-normal text-primary underline-offset-4 hover:underline">
                            Add it
                          </Link>
                        ) : null}
                      </td>
                    </tr>
                  ))}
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
                  lines: parsed.lines.map((l) => ({ channel_order_ref: l.ref, amount_paise: l.amountPaise })),
                }),
              { success: diff === 0 ? "Payout saved: it adds up" : "Payout saved with the difference", onSuccess: onDone },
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
