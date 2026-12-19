"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { CalendarClock, Loader2, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import { seatBookingAction } from "@/lib/advances/actions";
import { istClock } from "@/lib/advances/format";
import type { BoardBooking } from "@/lib/advances/queries";
import { formatINR } from "@/lib/money";
import { newClientUuid } from "@/lib/pos/uuid";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";

/**
 * Today's table bookings on the orders board. "Seat" opens the order on the
 * booked table with the booked menu and the advance attached: one tap.
 */
export function BookingsStrip({ bookings, canSeat }: { bookings: BoardBooking[]; canSeat: boolean }) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [busy, setBusy] = useState<string | null>(null);
  const requests = useRef<Record<string, string>>({});
  if (bookings.length === 0) return null;

  function seat(b: BoardBooking) {
    requests.current[b.id] ??= newClientUuid();
    setBusy(b.id);
    run(() => seatBookingAction({ order_id: b.id, client_uuid: requests.current[b.id] }), {
      success: (d) => `${b.customer_name} seated: order #${d.order_no}`,
      onSuccess: (d) => {
        delete requests.current[b.id];
        router.push(`/app/orders/${d.order_id}`);
      },
      onError: () => setBusy(null),
    });
  }

  return (
    <section aria-labelledby="bookings-heading" className="mt-4">
      <h2 id="bookings-heading" className="mb-2 flex items-center gap-2 text-base font-semibold">
        <CalendarClock className="size-5 text-muted-foreground" aria-hidden /> Bookings today
      </h2>
      <ul className="-mx-3 flex gap-2 overflow-x-auto px-3 pb-1 sm:mx-0 sm:flex-wrap sm:px-0">
        {bookings.map((b) => (
          <li key={b.id} className="flex min-w-60 shrink-0 items-center gap-3 rounded-xl border border-sky-200 bg-sky-50 p-3 dark:bg-sky-950/20">
            <div className="min-w-0 flex-1">
              <p className="tabular text-sm font-bold">{istClock(b.due_at)}</p>
              <Link href={`/app/preorders/${b.id}`} className="block truncate font-semibold hover:underline">
                {b.customer_name}
              </Link>
              <p className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                {b.party_size ? (
                  <span className="inline-flex items-center gap-1">
                    <Users className="size-3.5" aria-hidden /> {b.party_size}
                  </span>
                ) : null}
                {b.tables.length ? <span>{b.tables.map((t) => t.name).join(", ")}</span> : null}
                {b.advancePaise > 0 ? <span>Advance {formatINR(b.advancePaise)}</span> : null}
              </p>
            </div>
            {b.seated ? (
              <span className="text-xs font-semibold text-indigo-700">Seated</span>
            ) : canSeat ? (
              <Button type="button" size="sm" className="h-10" disabled={pending} onClick={() => seat(b)}>
                {busy === b.id && pending ? <Loader2 className="animate-spin" aria-hidden /> : null} Seat
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
