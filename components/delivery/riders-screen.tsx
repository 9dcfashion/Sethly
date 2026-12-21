"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import { ArrowLeft, Bike, Loader2, Pencil, Plus, Wallet } from "lucide-react";
import { Chip } from "@/components/channels/order-channel-bar";
import { useOrderAction } from "@/components/orders/use-order-action";
import { EmptyState } from "@/components/shared/empty-state";
import { Field } from "@/components/shared/field";
import { StatusBadge } from "@/components/shared/status-badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { riderHandoverAction, saveRiderAction, setDeliveryChargeAction } from "@/lib/delivery/actions";
import { COLLECT_MODES, COLLECT_MODE_SHORT, handoverShort, handoverTotals, isCollectMode, type CollectMode } from "@/lib/delivery/delivery";
import type { DeliveryCard, HandoverSummary as HandoverRow, RiderRow } from "@/lib/delivery/queries";
import { formatMobile } from "@/lib/gst";
import { formatINR, rupeesToPaise } from "@/lib/money";
import { formatClock } from "@/lib/orders/time";
import { newClientUuid } from "@/lib/pos/uuid";
import { cn } from "@/lib/utils";

const rupees = (paise: number) => (paise > 0 ? String(paise / 100) : "0");

/**
 * Riders of the outlet and the end-of-shift hand-over: tap a rider, check his
 * orders (how each guest paid), the cash and his UPI, Settle. Unpaid orders
 * are billed in the same step with the way the guest paid.
 */
export function RidersScreen({
  outletId,
  riders,
  cards,
  handovers,
  floatsOut = {},
  deliveryChargePaise,
  can,
}: {
  outletId: string;
  riders: RiderRow[];
  cards: DeliveryCard[];
  handovers: HandoverRow[];
  /** Float each rider took from the drawer since his last hand-over (only that comes back). */
  floatsOut?: Record<string, number>;
  deliveryChargePaise: number;
  can: { manageCharge: boolean; settle: boolean };
}) {
  const act = useOrderAction();
  const [editing, setEditing] = useState<RiderRow | "new" | null>(null);
  const [chargeOpen, setChargeOpen] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const due = (riderId: string) => cards.filter((c) => c.rider_id === riderId && (c.stage === "delivered" || c.stage === "refused"));
  const out = (riderId: string) => cards.filter((c) => c.rider_id === riderId && c.stage === "out").length;
  const active = riders.filter((r) => r.is_active);
  const names = new Map(riders.map((r) => [r.id, r.name]));
  const rider = riders.find((r) => r.id === selected) ?? null;

  return (
    <div className="mx-auto w-full max-w-5xl p-3 pb-10 sm:p-4">
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Link href="/app/orders/deliveries" aria-label="Back to deliveries" className="inline-flex size-10 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground">
          <ArrowLeft className="size-5" aria-hidden />
        </Link>
        <h1 className="flex-1 text-[22px] font-bold sm:text-2xl">Riders and hand-over</h1>
        {can.manageCharge ? (
          <Button variant="outline" onClick={() => setChargeOpen(true)}>
            Delivery charge {formatINR(deliveryChargePaise)}
            <Pencil aria-hidden />
          </Button>
        ) : null}
        <Button variant="brand" onClick={() => setEditing("new")}>
          <Plus aria-hidden />
          Add rider
        </Button>
      </div>

      {active.length === 0 ? (
        <EmptyState icon={Bike} title="No riders yet" description="Add the riders of this outlet. Then pick one on a delivery order in one tap." />
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {active.map((r) => {
            const orders = due(r.id);
            const totals = handoverTotals(orders.map(toShift), floatsOut[r.id] ?? 0);
            return (
              <article key={r.id} className={cn("rounded-xl border bg-card p-3", selected === r.id && "border-navy ring-2 ring-navy/20")}>
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-base font-bold">{r.name}</p>
                    <p className="text-sm text-muted-foreground">
                      {r.phone ? formatMobile(r.phone) : "No phone"} · float taken {formatINR(floatsOut[r.id] ?? 0)}
                      {r.float_paise ? ` (usual ${formatINR(r.float_paise)})` : ""}
                    </p>
                  </div>
                  <Button size="icon" variant="ghost" aria-label={`Change ${r.name}`} onClick={() => setEditing(r)}>
                    <Pencil aria-hidden />
                  </Button>
                </div>
                <p className="mt-2 text-sm">
                  {orders.length} delivered{out(r.id) > 0 ? ` · ${out(r.id)} out now` : ""} · cash {formatINR(totals.cashToHandOverPaise)}
                  {totals.riderUpiDuePaise > 0 ? ` · UPI ${formatINR(totals.riderUpiDuePaise)}` : ""}
                </p>
                <Button className="mt-3 w-full" variant={selected === r.id ? "default" : "outline"} disabled={orders.length === 0 && !floatsOut[r.id]} onClick={() => setSelected(selected === r.id ? null : r.id)}>
                  <Wallet aria-hidden />
                  Hand over
                </Button>
              </article>
            );
          })}
        </div>
      )}

      {rider ? <HandoverPanel key={rider.id} outletId={outletId} rider={rider} floatOutPaise={floatsOut[rider.id] ?? 0} orders={due(rider.id)} canSettle={can.settle} onDone={() => setSelected(null)} /> : null}

      {handovers.length > 0 ? (
        <section className="mt-8" aria-labelledby="recent-handovers">
          <h2 id="recent-handovers" className="mb-2 text-base font-semibold">
            Hand-overs today and yesterday
          </h2>
          <ul className="divide-y rounded-xl border bg-card">
            {handovers.map((h) => (
              <li key={h.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-3 py-2 text-sm">
                <span className="font-semibold">{names.get(h.rider_id) ?? "Rider"}</span>
                <span className="tabular text-muted-foreground">{formatClock(h.created_at)}</span>
                <span>{h.order_count} orders</span>
                <span className="tabular">cash {formatINR(h.cash_paise)}</span>
                {h.rider_upi_paise > 0 ? <span className="tabular">UPI {formatINR(h.rider_upi_paise)}</span> : null}
                {h.short_paise === 0 ? (
                  <StatusBadge tone="green" label="Matched" />
                ) : (
                  <StatusBadge tone={h.short_paise > 0 ? "red" : "amber"} label={h.short_paise > 0 ? `Short ${formatINR(h.short_paise)}` : `Extra ${formatINR(-h.short_paise)}`} />
                )}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <RiderDialog outletId={outletId} rider={editing} pending={act.pending} onOpenChange={(open) => !open && setEditing(null)} onSave={(input) => act.run(() => saveRiderAction(input), { success: "Rider saved", onSuccess: () => setEditing(null) })} />
      <Dialog open={chargeOpen} onOpenChange={(open) => !act.pending && setChargeOpen(open)}>
        <DialogContent className="sm:max-w-sm">
          {chargeOpen ? (
            <AmountForm
              title="Delivery charge"
              description="Added to every phone / WhatsApp delivery of this outlet, taxed like the food. Staff can change it on an order."
              initial={rupees(deliveryChargePaise)}
              pending={act.pending}
              onSave={(paise) => act.run(() => setDeliveryChargeAction({ outlet_id: outletId, delivery_charge_paise: paise }), { success: "Delivery charge saved", onSuccess: () => setChargeOpen(false) })}
            />
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function toShift(c: DeliveryCard) {
  return { id: c.id, order_no: c.order_no, total_paise: c.total_paise, collect_mode: c.collect_mode, refused: c.stage === "refused" };
}

function HandoverPanel({
  outletId,
  rider,
  floatOutPaise,
  orders,
  canSettle,
  onDone,
}: {
  outletId: string;
  rider: RiderRow;
  floatOutPaise: number;
  orders: DeliveryCard[];
  canSettle: boolean;
  onDone: () => void;
}) {
  const act = useOrderAction();
  const request = useRef<string>(newClientUuid());
  const [modes, setModes] = useState<Record<string, CollectMode>>(() =>
    Object.fromEntries(orders.map((o) => [o.id, isCollectMode(o.collect_mode) ? o.collect_mode : "cash"])),
  );
  const [floatText, setFloatText] = useState(rupees(floatOutPaise));
  const floatPaise = rupeesToPaise(floatText) ?? 0;
  const shift = orders.map((o) => ({ ...toShift(o), collect_mode: o.stage === "refused" ? null : modes[o.id] }));
  const totals = handoverTotals(shift, floatPaise);
  const [cashText, setCashText] = useState<string | null>(null);
  const [upiText, setUpiText] = useState<string | null>(null);
  const cash = cashText === null ? totals.cashToHandOverPaise : (rupeesToPaise(cashText) ?? 0);
  const upi = upiText === null ? totals.riderUpiDuePaise : (rupeesToPaise(upiText) ?? 0);
  const short = handoverShort(totals, cash, upi);
  const unpaid = orders.filter((o) => !o.paid && o.stage !== "refused").length;

  function settle() {
    act.run(
      () =>
        riderHandoverAction({
          client_uuid: request.current,
          outlet_id: outletId,
          rider_id: rider.id,
          orders: orders.map((o) => ({ order_id: o.id, collect_mode: o.stage === "refused" || o.channel ? null : modes[o.id] })),
          cash_paise: cash,
          rider_upi_paise: upi,
          float_paise: floatPaise,
        }),
      {
        success: (r) =>
          r.short_paise === 0
            ? `${rider.name} handed over. Everything adds up${r.billsPosted ? ` (${r.billsPosted} bills made)` : ""}.`
            : r.short_paise > 0
              ? `${rider.name} handed over ${formatINR(r.short_paise)} short. It is recorded.`
              : `${rider.name} handed over ${formatINR(-r.short_paise)} extra. It is recorded.`,
        onSuccess: onDone,
      },
    );
  }

  return (
    <section aria-labelledby="handover-title" className="mt-5 rounded-2xl border-2 border-navy/20 bg-card p-4">
      <h2 id="handover-title" className="text-lg font-bold">
        {rider.name}: hand over
      </h2>
      {orders.length === 0 ? <p className="mt-1 text-sm text-muted-foreground">No delivered orders. Only his float comes back.</p> : null}
      <ul className="mt-3 divide-y rounded-xl border">
        {orders.map((o) => (
          <li key={o.id} className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm">
            <span className="min-w-24 font-semibold">#{o.order_no}</span>
            <span className="min-w-0 flex-1 truncate text-muted-foreground">{o.customer_name ?? o.address ?? ""}</span>
            <span className="tabular font-semibold">{o.stage === "refused" ? "Refused" : formatINR(o.total_paise)}</span>
            {o.stage === "refused" || o.channel ? null : (
              <span className="flex w-full flex-wrap gap-1 sm:w-auto" role="group" aria-label={`How order ${o.order_no} was paid`}>
                {COLLECT_MODES.map((m) => (
                  <Chip key={m} active={modes[o.id] === m} onClick={() => setModes((prev) => ({ ...prev, [o.id]: m }))}>
                    {COLLECT_MODE_SHORT[m]}
                  </Chip>
                ))}
              </span>
            )}
            {o.paid ? <StatusBadge tone="green" label="Billed" /> : null}
          </li>
        ))}
      </ul>

      <dl className="mt-4 grid gap-1 text-sm sm:max-w-md">
        <Row label={`${totals.count} orders`} value={formatINR(totals.totalPaise)} />
        {totals.prepaidPaise > 0 ? <Row label="Paid to the shop" value={formatINR(totals.prepaidPaise)} muted /> : null}
        <Row label="Cash he collected" value={formatINR(totals.cashDuePaise)} />
        <Row label="Float he took" value={formatINR(totals.floatPaise)} />
        <Row label="Cash to hand over" value={formatINR(totals.cashToHandOverPaise)} strong />
        {totals.riderUpiDuePaise > 0 ? <Row label="UPI to his phone: to send to you" value={formatINR(totals.riderUpiDuePaise)} strong /> : null}
      </dl>

      <div className="mt-4 grid gap-3 sm:grid-cols-3">
        <Field label="Float he took (₹)" htmlFor="handover-float">
          <Input id="handover-float" inputMode="decimal" className="h-11 text-base" value={floatText} onChange={(e) => setFloatText(e.target.value)} />
        </Field>
        <Field label="Cash received (₹)" htmlFor="handover-cash">
          <Input id="handover-cash" inputMode="decimal" className="h-11 text-base" value={cashText ?? rupees(totals.cashToHandOverPaise)} onChange={(e) => setCashText(e.target.value)} />
        </Field>
        <Field label="UPI received from him (₹)" htmlFor="handover-upi">
          <Input id="handover-upi" inputMode="decimal" className="h-11 text-base" value={upiText ?? rupees(totals.riderUpiDuePaise)} onChange={(e) => setUpiText(e.target.value)} />
        </Field>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-3">
        <p className={cn("text-sm font-semibold", short === 0 ? "text-emerald-700" : short > 0 ? "text-red-700" : "text-amber-700")} role="status">
          {short === 0 ? "Everything adds up." : short > 0 ? `${formatINR(short)} short.` : `${formatINR(-short)} more than expected.`}
        </p>
        {unpaid > 0 ? <p className="text-xs text-muted-foreground">{unpaid} unpaid {unpaid === 1 ? "order is" : "orders are"} billed now, with the way the guest paid.</p> : null}
        <Button size="lg" variant="brand" className="ms-auto" disabled={act.pending || (unpaid > 0 && !canSettle)} onClick={settle}>
          {act.pending ? <Loader2 className="animate-spin" aria-hidden /> : <Wallet aria-hidden />}
          Settle hand-over
        </Button>
      </div>
      {unpaid > 0 && !canSettle ? <p className="mt-2 text-xs text-red-700">Your role cannot take payments: ask a manager to settle unpaid orders.</p> : null}
    </section>
  );
}

function Row({ label, value, muted, strong }: { label: string; value: string; muted?: boolean; strong?: boolean }) {
  return (
    <div className={cn("flex justify-between gap-3", muted && "text-muted-foreground", strong && "font-semibold")}>
      <dt>{label}</dt>
      <dd className="tabular">{value}</dd>
    </div>
  );
}

function RiderDialog({
  outletId,
  rider,
  pending,
  onOpenChange,
  onSave,
}: {
  outletId: string;
  rider: RiderRow | "new" | null;
  pending: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (input: Record<string, unknown>) => void;
}) {
  return (
    <Dialog open={rider !== null} onOpenChange={(open) => !pending && onOpenChange(open)}>
      <DialogContent className="sm:max-w-sm">{rider !== null ? <RiderForm outletId={outletId} rider={rider === "new" ? null : rider} pending={pending} onSave={onSave} /> : null}</DialogContent>
    </Dialog>
  );
}

function RiderForm({ outletId, rider, pending, onSave }: { outletId: string; rider: RiderRow | null; pending: boolean; onSave: (input: Record<string, unknown>) => void }) {
  const [name, setName] = useState(rider?.name ?? "");
  const [phone, setPhone] = useState(rider?.phone ? formatMobile(rider.phone) : "");
  const [float, setFloat] = useState(rider ? rupees(rider.float_paise) : "500");
  const [active, setActive] = useState(rider?.is_active ?? true);
  return (
    <form
      noValidate
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        onSave({ id: rider?.id ?? null, outlet_id: outletId, name, phone, float_paise: rupeesToPaise(float) ?? 0, is_active: active });
      }}
    >
      <DialogHeader>
        <DialogTitle>{rider ? `Change ${rider.name}` : "Add a rider"}</DialogTitle>
        <DialogDescription>The float is the change he carries out; it comes back at the hand-over.</DialogDescription>
      </DialogHeader>
      <Field label="Name" htmlFor="rider-name" required>
        <Input id="rider-name" autoFocus maxLength={60} className="h-11 text-base" value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      <Field label="Mobile (for the slip on WhatsApp)" htmlFor="rider-phone">
        <Input id="rider-phone" type="tel" inputMode="tel" className="h-11 text-base" value={phone} onChange={(e) => setPhone(e.target.value)} />
      </Field>
      <Field label="Float (₹)" htmlFor="rider-float">
        <Input id="rider-float" inputMode="decimal" className="h-11 text-base" value={float} onChange={(e) => setFloat(e.target.value)} />
      </Field>
      {rider ? (
        <label htmlFor="rider-active" className="flex min-h-11 items-center justify-between gap-3 rounded-xl border px-3 text-sm font-medium">
          Working here
          <Switch id="rider-active" checked={active} onCheckedChange={setActive} />
        </label>
      ) : null}
      <DialogFooter>
        <Button type="submit" size="lg" disabled={pending}>
          {pending ? <Loader2 className="animate-spin" aria-hidden /> : null}
          Save rider
        </Button>
      </DialogFooter>
    </form>
  );
}

function AmountForm({ title, description, initial, pending, onSave }: { title: string; description: string; initial: string; pending: boolean; onSave: (paise: number) => void }) {
  const [text, setText] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      noValidate
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        const paise = text.trim() ? rupeesToPaise(text) : 0;
        if (paise === null || paise < 0) return setError("Enter an amount in rupees");
        onSave(paise);
      }}
    >
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
      </DialogHeader>
      <Field label="Amount (₹)" htmlFor="amount-input" error={error}>
        <Input id="amount-input" autoFocus inputMode="decimal" className="h-11 text-base" value={text} onChange={(e) => (setText(e.target.value), setError(null))} />
      </Field>
      <DialogFooter>
        <Button type="submit" size="lg" disabled={pending}>
          Save
        </Button>
      </DialogFooter>
    </form>
  );
}
