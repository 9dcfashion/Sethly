"use client";

import Link from "next/link";
import { useState } from "react";
import { Bike, Check, Loader2, MessageCircle, PackageCheck, Pencil, Printer, Smartphone, XCircle } from "lucide-react";
import { closePrintWindow, kotPrintUrl, openBlankPrintWindow, showInPrintWindow } from "@/components/orders/print-window";
import { ReasonDialog } from "@/components/orders/reason-dialog";
import { useManagerFallback } from "@/components/approvals/use-manager-fallback";
import { useOrderAction } from "@/components/orders/use-order-action";
import { Field } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { cancelChannelOrderAction, setOrderChannelAction, setOrderChargesAction } from "@/lib/channels/actions";
import { CANCEL_FOOD, CANCEL_FOOD_LABELS, type CancelFood } from "@/lib/channels/types";
import { dispatchOrderAction, markDeliveredAction, refuseDeliveryAction, updateOrderDeliveryAction } from "@/lib/delivery/actions";
import {
  COLLECT_MODES,
  COLLECT_MODE_SHORT,
  DELIVERY_STAGE_LABELS,
  buildRiderSlip,
  changeDue,
  deliveryStage,
  floatWarning,
  riderWhatsAppUrl,
  type CollectMode,
} from "@/lib/delivery/delivery";
import { formatINR, rupeesToPaise } from "@/lib/money";
import { settleChannelOrderAction } from "@/lib/settle/actions";
import { useAppRouter } from "@/lib/use-app-router";
import { cn } from "@/lib/utils";

export interface ChannelBarOrder {
  id: string;
  /** Where a manager approves a cancel (PIN). */
  outlet_id: string;
  order_no: number;
  order_type: "dine_in" | "takeaway" | "delivery";
  status: "pending" | "open" | "billed" | "settled" | "cancelled";
  customer_name: string | null;
  customer_phone: string | null;
  delivery_address: string | null;
  note: string | null;
  channel_order_ref: string | null;
  packing_charge_paise: number;
  delivery_charge_paise: number;
  rider_id: string | null;
  collect_mode: string | null;
  pay_with_paise: number | null;
  dispatched_at: string | null;
  delivered_at: string | null;
  refused_at: string | null;
  rider_handover_id: string | null;
}

export interface ChannelBarProps {
  order: ChannelBarOrder;
  /** The app the order came in on, or null for the restaurant's own order. */
  app: { id: string; name: string; taxByOperator: boolean; operatorGstin: string | null } | null;
  brand: string | null;
  /** Switched-on apps, to move an order onto one. */
  apps: Array<{ id: string; name: string }>;
  riders: Array<{ id: string; name: string; phone: string | null; float_paise: number }>;
  outletName: string;
  /** The whole order's total as the check says. */
  totalPaise: number;
  /** Bill 1 is the only bill and nothing is paid yet (an app order closes in one tap). */
  singleBill: boolean;
  itemCount: number;
  unsentCount: number;
  items: Array<{ quantity: string; name: string }>;
  can: { settle: boolean; void: boolean };
  /** The outlet prints KOTs from this device: closing an app order with new dishes prints their KOT. */
  kotPrint: boolean;
}

const NOTES = [500_00, 1000_00, 2000_00];

/**
 * The online part of an order screen: an app order (Swiggy, Zomato…) or an own
 * delivery. Everything on one strip: the app and its order number, the packing
 * or delivery charge, the rider (one tap), how the guest pays and the change,
 * the rider slip, out for delivery, delivered, refused, cancelled by the app.
 */
export function OrderChannelBar(props: ChannelBarProps) {
  const { order, app } = props;
  if (app) return <AppOrderBar {...props} app={app} />;
  if (order.order_type === "delivery") return <OwnDeliveryBar {...props} />;
  if (props.apps.length > 0 && order.status === "open" && props.singleBill) return <MoveToAppBar {...props} />;
  return null;
}

function Strip({ children, tone = "saffron" }: { children: React.ReactNode; tone?: "saffron" | "sky" }) {
  return (
    <div
      role="region"
      aria-label="Online order"
      className={cn(
        "flex flex-wrap items-center gap-2 rounded-xl border px-3 py-2 text-sm",
        tone === "saffron" ? "border-amber-200 bg-amber-50 text-amber-950" : "border-sky-200 bg-sky-50 text-sky-950",
      )}
    >
      {children}
    </div>
  );
}

// ── App order ────────────────────────────────────────────────────────────────

function AppOrderBar({ order, app, brand, totalPaise, singleBill, itemCount, unsentCount, can, kotPrint }: ChannelBarProps & { app: NonNullable<ChannelBarProps["app"]> }) {
  const router = useAppRouter();
  const act = useOrderAction();
  const manager = useManagerFallback();
  const [dialog, setDialog] = useState<"packing" | "cancel" | null>(null);
  const [food, setFood] = useState<CancelFood>("wasted");
  const [compensation, setCompensation] = useState("");
  const running = order.status === "open" || order.status === "billed";
  const canClose = can.settle && running && singleBill && itemCount > 0;
  const stage = deliveryStage(order);

  function closeOrder() {
    // New dishes go to the kitchen with the payment: open the KOT window inside the tap so the browser allows it.
    const win = kotPrint && unsentCount > 0 ? openBlankPrintWindow() : null;
    act.run(() => settleChannelOrderAction({ order_id: order.id, bill_no: 1, expected_total_paise: totalPaise }), {
      success: (r) => `Order #${order.order_no} closed: bill ${r.invoiceNumber}, paid on ${app.name}${r.kot ? `. KOT #${r.kot.no} sent` : ""}`,
      // Still cooking: "Picked up" on the delivery board when the app's rider takes it.
      onSuccess: (r) => {
        if (r.kot && win) showInPrintWindow(win, kotPrintUrl(order.id, r.kot.id), (url) => router.push(url));
        else closePrintWindow(win);
        router.push("/app/orders");
      },
      onError: () => closePrintWindow(win),
    });
  }

  return (
    <Strip>
      <span className="inline-flex items-center gap-1.5 font-semibold">
        <Smartphone className="size-4" aria-hidden />
        {app.name}
        {order.channel_order_ref ? <span className="tabular font-normal">#{order.channel_order_ref}</span> : null}
      </span>
      {brand ? <span className="rounded-md bg-navy px-2 py-0.5 text-xs font-bold text-white">{brand}</span> : null}
      {app.taxByOperator ? <span className="text-xs">No GST on food: {app.name} pays it (section 9(5)).</span> : null}
      {order.packing_charge_paise > 0 || running ? (
        <button
          type="button"
          disabled={!running || act.pending}
          onClick={() => setDialog("packing")}
          className="inline-flex min-h-9 items-center gap-1 rounded-lg px-2 text-xs font-medium underline-offset-2 hover:underline disabled:no-underline"
        >
          Packing {formatINR(order.packing_charge_paise)}
          {running ? <Pencil className="size-3" aria-hidden /> : null}
        </button>
      ) : null}
      <span className="ms-auto flex flex-wrap gap-2">
        {order.status === "settled" && stage === "preparing" ? (
          <Button size="sm" variant="outline" disabled={act.pending} onClick={() => act.run(() => dispatchOrderAction({ order_id: order.id }), { success: "Picked up by the app's rider" })}>
            <PackageCheck aria-hidden />
            Picked up
          </Button>
        ) : null}
        {canClose ? (
          <Button size="sm" variant="brand" disabled={act.pending || totalPaise < 0} onClick={closeOrder} title={unsentCount > 0 ? "New dishes go to the kitchen with it" : undefined}>
            {act.pending ? <Loader2 className="animate-spin" aria-hidden /> : <Check aria-hidden />}
            Paid on {app.name} · {formatINR(totalPaise)}
          </Button>
        ) : null}
        {running ? (
          <Button size="sm" variant="outline" disabled={act.pending} onClick={() => setDialog("cancel")}>
            <XCircle aria-hidden />
            Cancelled by {app.name}
          </Button>
        ) : null}
      </span>

      <ChargeDialog
        open={dialog === "packing"}
        title="Packing charge"
        description={`Billed with the food. ${app.taxByOperator ? `${app.name} pays the GST on it.` : ""}`}
        currentPaise={order.packing_charge_paise}
        quick={[0, 10_00, 20_00, 30_00]}
        pending={act.pending}
        onOpenChange={(open) => !open && setDialog(null)}
        onSave={(paise) =>
          act.run(() => setOrderChargesAction({ order_id: order.id, packing_charge_paise: paise }), {
            success: "Packing charge saved",
            onSuccess: () => setDialog(null),
          })
        }
      />
      <ReasonDialog
        open={dialog === "cancel"}
        onOpenChange={(open) => !open && setDialog(null)}
        title={`${app.name} cancelled order #${order.order_no}?`}
        description="The order is cancelled. Cooked food is written off as wastage (the owner sees its cost)."
        confirmLabel="Cancel order"
        destructive
        presets={["Customer cancelled", "Rider did not come", "Item not available", "Restaurant too busy"]}
        pending={act.pending}
        onConfirm={(reason) =>
          act.run(
            // Cooked food and no orders.void: a manager approves it here with their PIN.
            manager.wrap(
              (approvalId) =>
                cancelChannelOrderAction({
                  order_id: order.id,
                  reason,
                  food,
                  compensation_paise: compensation.trim() ? rupeesToPaise(compensation) : null,
                  approval_id: approvalId,
                }),
              "cancel_order",
              {
                outletId: order.outlet_id,
                reason,
                documentType: "order",
                documentId: order.id,
                documentLabel: `${app.name} order #${order.order_no}`,
                summary: `Cancel ${app.name} order #${order.order_no}. The kitchen has made the food.`,
              },
            ),
            {
              success: (r) => `Order #${order.order_no} cancelled${r.written_off_paise > 0 ? `. Food written off: ${formatINR(r.written_off_paise)}` : ""}`,
              onSuccess: () => router.push("/app/orders"),
            },
          )
        }
      >
        <fieldset className="grid gap-2">
          <legend className="mb-1 text-sm font-medium">The food</legend>
          {CANCEL_FOOD.map((f) => (
            <label key={f} className="flex min-h-10 cursor-pointer items-center gap-2 rounded-lg border px-3 text-sm has-[:checked]:border-navy has-[:checked]:bg-navy/5">
              <input type="radio" name="cancel-food" value={f} checked={food === f} onChange={() => setFood(f)} />
              {CANCEL_FOOD_LABELS[f]}
            </label>
          ))}
        </fieldset>
        <Field label={`${app.name} will pay (compensation)`} htmlFor="cancel-compensation" hint="Leave blank if none. The payout check looks for it.">
          <Input id="cancel-compensation" inputMode="decimal" placeholder="₹ 0" value={compensation} onChange={(e) => setCompensation(e.target.value)} className="h-11" />
        </Field>
      </ReasonDialog>
      {manager.dialog}
    </Strip>
  );
}

// ── Own delivery ─────────────────────────────────────────────────────────────

function OwnDeliveryBar({ order, riders, outletName, totalPaise, items, can }: ChannelBarProps) {
  const router = useAppRouter();
  const act = useOrderAction();
  const manager = useManagerFallback();
  const [dialog, setDialog] = useState<"charge" | "note" | "refuse" | null>(null);
  const stage = deliveryStage(order);
  const closed = order.status === "cancelled" || !!order.rider_handover_id;
  const mode = (order.collect_mode ?? "cash") as CollectMode;
  const rider = riders.find((r) => r.id === order.rider_id) ?? null;
  const paid = order.status === "settled";
  const slip = buildRiderSlip({
    outletName,
    orderNo: order.order_no,
    customerName: order.customer_name,
    phone: order.customer_phone,
    address: order.delivery_address,
    note: order.note,
    items,
    totalPaise,
    collectMode: mode,
    paid,
    payWithPaise: order.pay_with_paise,
    riderName: rider?.name ?? null,
    riderFloatPaise: rider?.float_paise ?? null,
  });
  const change = !paid && mode === "cash" ? changeDue(totalPaise, order.pay_with_paise) : null;
  const warning = change ? floatWarning(change, rider?.float_paise) : null;
  const whatsapp = rider ? riderWhatsAppUrl(rider.phone, slip) : null;
  const update = (patch: Record<string, unknown>, success?: string) =>
    act.run(() => updateOrderDeliveryAction({ order_id: order.id, ...patch }), { success });

  return (
    <Strip tone="sky">
      <span className="inline-flex items-center gap-1.5 font-semibold">
        <Bike className="size-4" aria-hidden />
        {DELIVERY_STAGE_LABELS[stage]}
      </span>

      {!closed ? (
        <span className="flex flex-wrap items-center gap-1" role="group" aria-label="Rider">
          {riders.length === 0 ? (
            <Link href="/app/orders/riders" className="text-xs font-medium underline underline-offset-2">
              Add your riders
            </Link>
          ) : (
            riders.map((r) => (
              <Chip key={r.id} active={order.rider_id === r.id} disabled={act.pending} onClick={() => update({ rider_id: order.rider_id === r.id ? null : r.id }, order.rider_id === r.id ? "Rider taken off" : `${r.name} takes it`)}>
                {r.name}
              </Chip>
            ))
          )}
        </span>
      ) : rider ? (
        <span className="text-xs">Rider: {rider.name}</span>
      ) : null}

      {!closed ? (
        <span className="flex flex-wrap items-center gap-1" role="group" aria-label="How the guest pays">
          {COLLECT_MODES.map((m) => (
            <Chip key={m} active={mode === m} disabled={act.pending} onClick={() => update({ collect_mode: m })}>
              {COLLECT_MODE_SHORT[m]}
            </Chip>
          ))}
        </span>
      ) : null}

      {!closed && !paid && mode === "cash" ? (
        <span className="flex flex-wrap items-center gap-1" role="group" aria-label="Guest pays with">
          <span className="text-xs">Pays with</span>
          {NOTES.filter((n) => n > totalPaise).map((n) => (
            <Chip key={n} active={order.pay_with_paise === n} disabled={act.pending} onClick={() => update({ pay_with_paise: order.pay_with_paise === n ? null : n })}>
              {formatINR(n).replace(".00", "")}
            </Chip>
          ))}
          <Chip active={!!order.pay_with_paise && !NOTES.includes(order.pay_with_paise)} disabled={act.pending} onClick={() => setDialog("note")}>
            Other
          </Chip>
          {change ? <span className="tabular text-xs font-semibold">Change {formatINR(change)}</span> : null}
        </span>
      ) : null}

      {!closed ? (
        <button
          type="button"
          disabled={act.pending || paid}
          onClick={() => setDialog("charge")}
          className="inline-flex min-h-9 items-center gap-1 rounded-lg px-2 text-xs font-medium underline-offset-2 hover:underline disabled:no-underline"
        >
          Delivery {formatINR(order.delivery_charge_paise)}
          {!paid ? <Pencil className="size-3" aria-hidden /> : null}
        </button>
      ) : null}

      {warning ? <p className="w-full text-xs font-semibold text-[#b45309]">{warning}</p> : null}
      {order.refused_at ? <p className="w-full text-xs font-semibold">Refused at the door. The cooked food was written off.</p> : null}

      <span className="ms-auto flex flex-wrap gap-2">
        <Button asChild size="sm" variant="outline">
          <a href={`/app/orders/${order.id}/rider-slip`} target="_blank" rel="noreferrer">
            <Printer aria-hidden />
            Slip
          </a>
        </Button>
        {whatsapp ? (
          <Button asChild size="sm" variant="outline">
            <a href={whatsapp} target="_blank" rel="noreferrer">
              <MessageCircle aria-hidden />
              Send to {rider?.name}
            </a>
          </Button>
        ) : null}
        {!closed && stage === "preparing" ? (
          <Button size="sm" variant="brand" disabled={act.pending || !order.rider_id} title={order.rider_id ? undefined : "Pick the rider first"} onClick={() => act.run(() => dispatchOrderAction({ order_id: order.id }), { success: `Out for delivery with ${rider?.name ?? "the rider"}` })}>
            <Bike aria-hidden />
            Out for delivery
          </Button>
        ) : null}
        {!closed && stage === "out" ? (
          <Button size="sm" variant="brand" disabled={act.pending} onClick={() => act.run(() => markDeliveredAction({ order_id: order.id }), { success: "Delivered", onSuccess: () => router.push("/app/orders/deliveries") })}>
            <Check aria-hidden />
            Delivered
          </Button>
        ) : null}
        {!closed && (stage === "out" || stage === "preparing") && can.void ? (
          <Button size="sm" variant="outline" disabled={act.pending} onClick={() => setDialog("refuse")}>
            <XCircle aria-hidden />
            Refused at door
          </Button>
        ) : null}
      </span>

      <ChargeDialog
        open={dialog === "charge"}
        title="Delivery charge"
        description="Billed with the food and taxed like it."
        currentPaise={order.delivery_charge_paise}
        quick={[0, 20_00, 30_00, 40_00, 50_00]}
        pending={act.pending}
        onOpenChange={(open) => !open && setDialog(null)}
        onSave={(paise) =>
          act.run(() => setOrderChargesAction({ order_id: order.id, delivery_charge_paise: paise }), { success: "Delivery charge saved", onSuccess: () => setDialog(null) })
        }
      />
      <ChargeDialog
        open={dialog === "note"}
        title="Guest pays with"
        description="The rider carries the change."
        currentPaise={order.pay_with_paise ?? 0}
        quick={[]}
        pending={act.pending}
        onOpenChange={(open) => !open && setDialog(null)}
        onSave={(paise) =>
          act.run(() => updateOrderDeliveryAction({ order_id: order.id, pay_with_paise: paise > 0 ? paise : null }), { onSuccess: () => setDialog(null) })
        }
      />
      <ReasonDialog
        open={dialog === "refuse"}
        onOpenChange={(open) => !open && setDialog(null)}
        title={`Refused at the door: order #${order.order_no}?`}
        description="The order is cancelled with this reason. Cooked food is written off as wastage; packed goods go back on the shelf."
        confirmLabel="Mark refused"
        destructive
        presets={["Ordered no onion", "Wrong order", "Guest not at home", "Took too long"]}
        pending={act.pending}
        onConfirm={(reason) =>
          act.run(
            // Cooked food or a paid bill and my role may not cancel them: a manager's PIN here.
            manager.wrap((approvalId) => refuseDeliveryAction({ order_id: order.id, reason, approval_id: approvalId }), "cancel_order", {
              outletId: order.outlet_id,
              reason,
              documentType: "order",
              documentId: order.id,
              documentLabel: `Delivery #${order.order_no}`,
              summary: `Delivery #${order.order_no} refused at the door: cancel it (and its bill).`,
            }),
            {
              success: (r) => `Marked refused${r.written_off_paise > 0 ? `. Food written off: ${formatINR(r.written_off_paise)}` : ""}`,
              onSuccess: () => router.push("/app/orders/deliveries"),
            },
          )
        }
      />
      {manager.dialog}
    </Strip>
  );
}

// ── Put an order on an app ───────────────────────────────────────────────────

function MoveToAppBar({ order, apps }: ChannelBarProps) {
  const act = useOrderAction();
  const [target, setTarget] = useState<{ id: string; name: string } | null>(null);
  const [ref, setRef] = useState("");
  return (
    <Strip>
      <span className="text-xs font-medium">Order came on an app?</span>
      {apps.map((a) => (
        <Chip key={a.id} active={false} disabled={act.pending} onClick={() => (setTarget(a), setRef(""))}>
          {a.name}
        </Chip>
      ))}
      <Dialog open={!!target} onOpenChange={(open) => !open && !act.pending && setTarget(null)}>
        <DialogContent className="sm:max-w-sm">
          <form
            noValidate
            className="grid gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (!target) return;
              act.run(() => setOrderChannelAction({ order_id: order.id, channel_id: target.id, channel_order_ref: ref }), {
                success: `Now a ${target.name} order: app prices on every dish`,
                onSuccess: () => setTarget(null),
              });
            }}
          >
            <DialogHeader>
              <DialogTitle>Move to {target?.name}</DialogTitle>
              <DialogDescription>Every dish takes the {target?.name} price; the packing charge is added.</DialogDescription>
            </DialogHeader>
            <Field label={`${target?.name ?? "App"} order number`} htmlFor="move-ref">
              <Input id="move-ref" autoFocus inputMode="text" autoComplete="off" className="h-11 text-base" value={ref} onChange={(e) => setRef(e.target.value)} />
            </Field>
            <DialogFooter>
              <Button type="submit" size="lg" disabled={act.pending}>
                {act.pending ? <Loader2 className="animate-spin" aria-hidden /> : null}
                Move order
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </Strip>
  );
}

// ── Small parts ──────────────────────────────────────────────────────────────

export function Chip({ active, disabled, onClick, children }: { active: boolean; disabled?: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "min-h-9 rounded-full border px-3 text-xs font-semibold outline-none transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-60",
        active ? "border-navy bg-navy text-white" : "border-current/20 bg-background text-foreground hover:bg-muted",
      )}
    >
      {children}
    </button>
  );
}

function ChargeDialog({
  open,
  title,
  description,
  currentPaise,
  quick,
  pending,
  onOpenChange,
  onSave,
}: {
  open: boolean;
  title: string;
  description: string;
  currentPaise: number;
  quick: number[];
  pending: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (paise: number) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <DialogContent className="sm:max-w-sm">
        {open ? <ChargeForm title={title} description={description} currentPaise={currentPaise} quick={quick} pending={pending} onSave={onSave} /> : null}
      </DialogContent>
    </Dialog>
  );
}

function ChargeForm({ title, description, currentPaise, quick, pending, onSave }: { title: string; description: string; currentPaise: number; quick: number[]; pending: boolean; onSave: (paise: number) => void }) {
  const [text, setText] = useState(currentPaise > 0 ? String(currentPaise / 100) : "");
  const [error, setError] = useState<string | null>(null);
  function save(value: string) {
    const paise = value.trim() ? rupeesToPaise(value) : 0;
    if (paise === null || paise < 0) return setError("Enter an amount in rupees");
    onSave(paise);
  }
  return (
    <form
      noValidate
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        save(text);
      }}
    >
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
      </DialogHeader>
      {quick.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          {quick.map((q) => (
            <Button key={q} type="button" variant="outline" disabled={pending} onClick={() => save(String(q / 100))}>
              {q === 0 ? "None" : formatINR(q).replace(".00", "")}
            </Button>
          ))}
        </div>
      ) : null}
      <Field label="Amount (₹)" htmlFor="charge-amount" error={error}>
        <Input id="charge-amount" autoFocus inputMode="decimal" className="h-11 text-base" value={text} onChange={(e) => (setText(e.target.value), setError(null))} />
      </Field>
      <DialogFooter>
        <Button type="submit" size="lg" disabled={pending}>
          {pending ? <Loader2 className="animate-spin" aria-hidden /> : null}
          Save
        </Button>
      </DialogFooter>
    </form>
  );
}
