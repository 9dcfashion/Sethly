"use client";

import Link from "next/link";
import { useState } from "react";
import { Bike, Check, ChefHat, Clock, MapPin, PackageCheck, Phone, Printer, Smartphone, Users, XCircle } from "lucide-react";
import { Chip } from "@/components/channels/order-channel-bar";
import { OfflineBanner } from "@/components/orders/offline-banner";
import { ReasonDialog } from "@/components/orders/reason-dialog";
import { useNow, useOnline } from "@/components/orders/use-live";
import { useManagerFallback } from "@/components/approvals/use-manager-fallback";
import { useOrderAction } from "@/components/orders/use-order-action";
import { EmptyState } from "@/components/shared/empty-state";
import { StatusBadge } from "@/components/shared/status-badge";
import { Button } from "@/components/ui/button";
import { dispatchOrderAction, markDeliveredAction, refuseDeliveryAction, updateOrderDeliveryAction } from "@/lib/delivery/actions";
import { COLLECT_MODE_LABELS, isCollectMode, type DeliveryStage } from "@/lib/delivery/delivery";
import type { DeliveryCard } from "@/lib/delivery/queries";
import { formatMobile } from "@/lib/gst";
import { formatINR } from "@/lib/money";
import { formatElapsed, minutesSince } from "@/lib/orders/time";
import { settleChannelOrderAction } from "@/lib/settle/actions";
import { cn } from "@/lib/utils";

const COLUMNS: Array<{ stage: DeliveryStage | "done"; title: string; empty: string }> = [
  { stage: "preparing", title: "Preparing", empty: "Nothing cooking for delivery." },
  { stage: "out", title: "Out for delivery", empty: "No rider is out." },
  { stage: "done", title: "Delivered: money with the rider", empty: "Every rider has handed over." },
];

/**
 * The delivery board: every delivery order of the outlet from the kitchen to
 * the door, with its age. Own deliveries: pick the rider in one tap, out,
 * delivered or refused. App orders: picked up by the app's rider.
 */
export function DeliveryBoard({
  cards,
  riders,
  can,
}: {
  cards: DeliveryCard[];
  riders: Array<{ id: string; name: string }>;
  can: { settle: boolean; void: boolean; handover: boolean };
}) {
  const now = useNow();
  const online = useOnline();
  const column = (c: DeliveryCard) => (c.stage === "delivered" || c.stage === "refused" ? "done" : c.stage);

  return (
    <div className="mx-auto w-full max-w-7xl p-3 pb-10 sm:p-4">
      <OfflineBanner online={online} className="mb-3" />
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <h1 className="flex-1 text-[22px] font-bold sm:text-2xl">Deliveries</h1>
        <Button asChild variant="outline" size="lg">
          <Link href="/app/orders/new?type=delivery">
            <Phone aria-hidden />
            Phone order
          </Link>
        </Button>
        {can.handover ? (
          <Button asChild variant="outline" size="lg">
            <Link href="/app/orders/riders">
              <Users aria-hidden />
              Riders and hand-over
            </Link>
          </Button>
        ) : null}
      </div>
      {cards.length === 0 ? (
        <EmptyState icon={Bike} title="No deliveries right now" description="Phone orders and Swiggy / Zomato orders show here from the kitchen to the door." />
      ) : (
        <div className="grid gap-5 lg:grid-cols-3">
          {COLUMNS.map((col) => {
            const list = cards.filter((c) => column(c) === col.stage);
            return (
              <section key={col.stage} aria-labelledby={`col-${col.stage}`} className="min-w-0">
                <h2 id={`col-${col.stage}`} className="mb-2 flex items-center gap-2 text-base font-semibold">
                  {col.title}
                  <span className="tabular rounded-full bg-muted px-2 text-sm font-normal">{list.length}</span>
                </h2>
                {list.length === 0 ? (
                  <p className="rounded-xl border border-dashed bg-card px-4 py-5 text-sm text-muted-foreground">{col.empty}</p>
                ) : (
                  <div className="grid gap-3">
                    {list.map((c) => (
                      <DeliveryCardView key={c.id} card={c} riders={riders} now={now} online={online} can={can} />
                    ))}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}

function DeliveryCardView({
  card,
  riders,
  now,
  online,
  can,
}: {
  card: DeliveryCard;
  riders: Array<{ id: string; name: string }>;
  now: number;
  online: boolean;
  can: { settle: boolean; void: boolean };
}) {
  const act = useOrderAction();
  const manager = useManagerFallback();
  const [refusing, setRefusing] = useState(false);
  const since = card.dispatched_at ?? card.created_at;
  const minutes = minutesSince(since, now);
  const title = card.channel ? `${card.channel}${card.channel_order_ref ? ` #${card.channel_order_ref}` : ""}` : `Delivery #${card.order_no}`;
  const rider = riders.find((r) => r.id === card.rider_id);
  const busy = act.pending || !online;
  const mode = isCollectMode(card.collect_mode) ? COLLECT_MODE_LABELS[card.collect_mode] : null;

  return (
    <article className={cn("rounded-xl border bg-card p-3", card.stage === "refused" && "border-red-200 bg-red-50/60")}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-1.5">
            {card.channel ? <Smartphone className="size-4 text-[#b85f00]" aria-hidden /> : <Bike className="size-4 text-sky-700" aria-hidden />}
            <Link href={`/app/orders/${card.id}`} className="truncate text-base font-bold underline-offset-2 hover:underline">
              {title}
            </Link>
            {card.channel ? <span className="tabular text-sm text-muted-foreground">#{card.order_no}</span> : null}
          </p>
          {card.customer_name || card.customer_phone ? (
            <p className="mt-0.5 flex flex-wrap items-center gap-x-3 text-sm">
              {card.customer_name ? <span className="font-medium">{card.customer_name}</span> : null}
              {card.customer_phone ? (
                <a href={`tel:${card.customer_phone}`} className="tabular inline-flex items-center gap-1 text-primary underline-offset-2 hover:underline">
                  <Phone className="size-3.5" aria-hidden />
                  {formatMobile(card.customer_phone)}
                </a>
              ) : null}
            </p>
          ) : null}
          {card.address && !card.channel ? (
            <p className="mt-0.5 flex items-start gap-1 text-sm text-muted-foreground">
              <MapPin className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              <span className="line-clamp-2">{card.address}</span>
            </p>
          ) : null}
        </div>
        <span className="tabular inline-flex shrink-0 items-center gap-1 text-sm text-muted-foreground">
          <Clock className="size-4" aria-hidden />
          {formatElapsed(minutes) || "now"}
        </span>
      </div>

      <p className="mt-2 line-clamp-2 text-sm">{card.summary || "No dishes yet"}</p>
      <div className="mt-2 flex flex-wrap items-center gap-2 text-sm">
        <span className="tabular font-semibold">{formatINR(card.total_paise)}</span>
        {card.paid ? <StatusBadge tone="green" label="Paid" /> : mode ? <span className="text-muted-foreground">{mode}</span> : null}
        {card.stage === "preparing" && card.unsent > 0 ? <StatusBadge tone="amber" label={`${card.unsent} not sent to kitchen`} /> : null}
        {card.stage === "preparing" && card.unsent === 0 && card.ready ? <StatusBadge tone="green" label="Ready" /> : null}
        {card.stage === "preparing" && card.unsent === 0 && !card.ready ? (
          <span className="inline-flex items-center gap-1 text-muted-foreground">
            <ChefHat className="size-4" aria-hidden /> Cooking
          </span>
        ) : null}
        {card.stage === "refused" ? <StatusBadge tone="red" label={card.cancel_reason ?? "Refused at door"} /> : null}
      </div>

      {!card.channel && (card.stage === "preparing" || card.stage === "out") ? (
        <div className="mt-2 flex flex-wrap gap-1" role="group" aria-label="Rider">
          {riders.length === 0 ? (
            <Link href="/app/orders/riders" className="text-xs font-medium underline underline-offset-2">
              Add your riders
            </Link>
          ) : (
            riders.map((r) => (
              <Chip
                key={r.id}
                active={card.rider_id === r.id}
                disabled={busy}
                onClick={() => act.run(() => updateOrderDeliveryAction({ order_id: card.id, rider_id: card.rider_id === r.id ? null : r.id }), { success: card.rider_id === r.id ? undefined : `${r.name} takes #${card.order_no}` })}
              >
                {r.name}
              </Chip>
            ))
          )}
        </div>
      ) : rider ? (
        <p className="mt-2 text-sm text-muted-foreground">Rider: {rider.name}</p>
      ) : null}

      <div className="mt-3 flex flex-wrap gap-2">
        {card.channel && card.stage === "preparing" ? (
          card.paid ? (
            <Button size="sm" variant="brand" disabled={busy} onClick={() => act.run(() => dispatchOrderAction({ order_id: card.id }), { success: `${title} picked up` })}>
              <PackageCheck aria-hidden />
              Picked up
            </Button>
          ) : can.settle ? (
            <Button
              size="sm"
              variant="brand"
              disabled={busy || card.unsent > 0}
              onClick={() =>
                act.run(
                  async () => {
                    const paid = await settleChannelOrderAction({ order_id: card.id, bill_no: 1, expected_total_paise: card.total_paise });
                    if (!paid.ok) return { ok: false as const, error: paid.error };
                    return dispatchOrderAction({ order_id: card.id });
                  },
                  { success: `${title} picked up and closed: paid on ${card.channel}` },
                )
              }
            >
              <PackageCheck aria-hidden />
              Picked up · paid on {card.channel}
            </Button>
          ) : null
        ) : null}
        {!card.channel && card.stage === "preparing" ? (
          <Button size="sm" variant="brand" disabled={busy || !card.rider_id || card.unsent > 0} title={card.rider_id ? undefined : "Pick the rider first"} onClick={() => act.run(() => dispatchOrderAction({ order_id: card.id }), { success: `Out with ${rider?.name ?? "the rider"}` })}>
            <Bike aria-hidden />
            Out for delivery
          </Button>
        ) : null}
        {!card.channel && card.stage === "out" ? (
          <Button size="sm" variant="brand" disabled={busy} onClick={() => act.run(() => markDeliveredAction({ order_id: card.id }), { success: `#${card.order_no} delivered` })}>
            <Check aria-hidden />
            Delivered
          </Button>
        ) : null}
        {!card.channel && (card.stage === "out" || card.stage === "preparing") && can.void ? (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => setRefusing(true)}>
            <XCircle aria-hidden />
            Refused
          </Button>
        ) : null}
        {!card.channel && card.stage !== "refused" ? (
          <Button asChild size="sm" variant="outline">
            <a href={`/app/orders/${card.id}/rider-slip`} target="_blank" rel="noreferrer" aria-label={`Print the rider slip of order ${card.order_no}`}>
              <Printer aria-hidden />
              Slip
            </a>
          </Button>
        ) : null}
      </div>

      <ReasonDialog
        open={refusing}
        onOpenChange={setRefusing}
        title={`Refused at the door: order #${card.order_no}?`}
        description="The order is cancelled with this reason. Cooked food is written off as wastage; packed goods go back on the shelf."
        confirmLabel="Mark refused"
        destructive
        presets={["Ordered no onion", "Wrong order", "Guest not at home", "Took too long"]}
        pending={act.pending}
        onConfirm={(reason) =>
          act.run(
            // Cooked food or a paid bill and my role may not cancel them: a manager's PIN here.
            manager.wrap((approvalId) => refuseDeliveryAction({ order_id: card.id, reason, approval_id: approvalId }), "cancel_order", {
              outletId: card.outlet_id,
              reason,
              documentType: "order",
              documentId: card.id,
              documentLabel: `Delivery #${card.order_no}`,
              summary: `Delivery #${card.order_no} refused at the door: cancel it (and its bill).`,
            }),
            {
              success: (r) => `Marked refused${r.written_off_paise > 0 ? `. Food written off: ${formatINR(r.written_off_paise)}` : ""}`,
              onSuccess: () => setRefusing(false),
            },
          )
        }
      />
      {manager.dialog}
    </article>
  );
}
