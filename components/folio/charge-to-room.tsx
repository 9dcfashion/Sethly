"use client";

import { useState, useTransition } from "react";
import { BedDouble, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { openRoomsAction } from "@/lib/folio/actions";
import type { OpenRoom } from "@/lib/folio/types";
import { formatINR } from "@/lib/money";
import type { PosCustomer } from "@/lib/pos/types";
import { cn } from "@/lib/utils";

/**
 * The guest as the till's bill customer: the bill is in the guest's name (the record the
 * stay uses), without a GSTIN (room service is a B2C bill; the company's GST bill is the
 * room bill made at check-out).
 */
export function roomGuest(room: Pick<OpenRoom, "customerId" | "guestName" | "guestPhone">): PosCustomer {
  return {
    id: room.customerId,
    name: room.guestName,
    phone: room.guestPhone,
    email: null,
    gstin: null,
    address: null,
    pincode: null,
    state_code: null,
    whatsapp_opt_in: false,
  };
}

/**
 * "Charge to room" (D19): tap it, then tap the room. Two taps; no money is taken: the bill goes
 * on the guest's room and is paid at check-out. Used by the till and the settle screen, only
 * at an outlet with rooms. The open rooms are read when the button is tapped (always current).
 */
export function ChargeToRoom({
  outletId,
  totalPaise,
  busy = false,
  disabled = false,
  disabledReason,
  onPick,
  className,
}: {
  outletId: string;
  totalPaise: number;
  /** The bill is being saved (shows a spinner on the chosen room). */
  busy?: boolean;
  disabled?: boolean;
  disabledReason?: string | null;
  onPick: (room: OpenRoom) => void;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [rooms, setRooms] = useState<OpenRoom[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [loading, startLoading] = useTransition();

  function toggle() {
    if (open) return setOpen(false);
    setOpen(true);
    setError(null);
    startLoading(async () => {
      try {
        const result = await openRoomsAction({ outlet_id: outletId });
        if (result.ok) setRooms(result.data);
        else setError(result.error);
      } catch {
        setError("Could not load the rooms. Check your connection.");
      }
    });
  }

  return (
    <div className={cn("grid gap-2", className)}>
      <Button type="button" variant="outline" className="h-11 justify-start gap-2" disabled={disabled || busy} aria-expanded={open} onClick={toggle}>
        <BedDouble aria-hidden />
        Charge to room
        <span className="ml-auto text-xs font-normal text-muted-foreground">{formatINR(totalPaise)} · paid at check-out</span>
      </Button>
      {disabled && disabledReason ? <p className="text-xs text-muted-foreground">{disabledReason}</p> : null}
      {open ? (
        <div className="rounded-lg border bg-muted/30 p-2" role="group" aria-label="Pick the room">
          {loading && rooms === null ? (
            <p className="flex items-center gap-2 p-2 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" aria-hidden /> Finding the rooms…
            </p>
          ) : error ? (
            <p className="p-2 text-sm text-destructive" role="alert">
              {error}
            </p>
          ) : rooms && rooms.length === 0 ? (
            <p className="p-2 text-sm text-muted-foreground">No guest is checked in here. Check the guest in on the Rooms page first.</p>
          ) : (
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {(rooms ?? []).map((r) => (
                <Button
                  key={r.folioId}
                  type="button"
                  variant="secondary"
                  className="h-auto min-h-14 flex-col items-start gap-0.5 px-3 py-2 text-left whitespace-normal"
                  disabled={busy}
                  aria-label={`Charge ${formatINR(totalPaise)} to room ${r.roomNo}, ${r.guestName}`}
                  onClick={() => {
                    setPicked(r.folioId);
                    onPick(r);
                  }}
                >
                  <span className="flex w-full items-center gap-1.5 text-base font-semibold">
                    Room {r.roomNo}
                    {busy && picked === r.folioId ? <Loader2 className="ml-auto size-4 animate-spin" aria-hidden /> : null}
                  </span>
                  <span className="w-full truncate text-xs font-normal text-muted-foreground">{r.guestName}</span>
                </Button>
              ))}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
