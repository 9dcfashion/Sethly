"use client";

import { useState } from "react";
import Link from "next/link";
import { BedDouble, ChevronRight, Plus } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatDate } from "@/lib/dates";
import type { FolioRow } from "@/lib/folio/types";
import { formatINR } from "@/lib/money";
import { StayFormDialog, type KnownRoom } from "./stay-form-dialog";

function StayCard({ row }: { row: FolioRow }) {
  const owed = row.owed_paise;
  return (
    <li>
      <Link
        href={`/app/rooms/${row.id}`}
        className="flex min-h-16 items-center gap-3 rounded-xl border bg-card px-3 py-2.5 outline-none hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <span className="flex size-12 shrink-0 flex-col items-center justify-center rounded-lg bg-sky-100 text-sky-800">
          <span className="text-[10px] leading-none uppercase">Room</span>
          <span className="text-base leading-tight font-bold">{row.room_no}</span>
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium">{row.guest_company ? `${row.guest_name} · ${row.guest_company}` : row.guest_name}</span>
          <span className="block truncate text-xs text-muted-foreground">
            {row.status === "open"
              ? `In since ${formatDate(row.check_in_date)} · ${formatINR(row.nightly_rate_paise)} a night + GST`
              : `Checked out ${formatDate(row.checked_out_at)}${row.nights ? ` · ${row.nights} ${row.nights === 1 ? "night" : "nights"}` : ""}`}
          </span>
        </span>
        <span className="shrink-0 text-right">
          {owed > 0 ? (
            <>
              <span className="tabular block text-sm font-semibold">{formatINR(owed)}</span>
              <span className="block text-xs text-muted-foreground">{row.status === "open" ? "on the room" : "still owed"}</span>
            </>
          ) : row.status === "open" ? (
            <span className="text-xs text-muted-foreground">Nothing on the room yet</span>
          ) : (
            <Badge variant="secondary">Paid</Badge>
          )}
        </span>
        <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      </Link>
    </li>
  );
}

/**
 * The front desk's one screen: who is in which room, what each owes, and the stays checked out
 * but not paid yet. "Check a guest in" is one form; tapping a room opens its bill and check-out.
 */
export function RoomsBoard({ rows, outletId, canCheckIn }: { rows: FolioRow[]; outletId: string; canCheckIn: boolean }) {
  const [open, setOpen] = useState(false);
  const inHouse = rows.filter((r) => r.status === "open");
  const owed = rows.filter((r) => r.status === "checked_out" && r.owed_paise > 0);
  const done = rows.filter((r) => r.status === "checked_out" && r.owed_paise <= 0);
  const taken = new Set(inHouse.map((r) => r.room_no));
  // Rooms used before and free now, with their last price per night (newest stay first).
  const known = new Map<string, KnownRoom>();
  for (const r of [...rows].sort((a, b) => b.check_in_at.localeCompare(a.check_in_at))) {
    if (!known.has(r.room_no) && r.outlet_id === outletId) known.set(r.room_no, { roomNo: r.room_no, lastRatePaise: r.nightly_rate_paise });
  }
  const freeRooms = [...known.values()].filter((r) => !taken.has(r.roomNo)).sort((a, b) => a.roomNo.localeCompare(b.roomNo, undefined, { numeric: true }));
  const owedTotal = owed.reduce((s, r) => s + r.owed_paise, 0);

  return (
    <div className="grid gap-5">
      {canCheckIn ? (
        <div>
          <Button className="h-11" onClick={() => setOpen(true)}>
            <Plus aria-hidden /> Check a guest in
          </Button>
          {open ? <StayFormDialog open={open} onOpenChange={setOpen} outletId={outletId} freeRooms={freeRooms} /> : null}
        </div>
      ) : null}

      <section aria-labelledby="rooms-in">
        <h2 id="rooms-in" className="mb-2 text-sm font-semibold">
          In the rooms now {inHouse.length > 0 ? <span className="font-normal text-muted-foreground">· {inHouse.length}</span> : null}
        </h2>
        {inHouse.length === 0 ? (
          <div className="flex items-center gap-3 rounded-xl border border-dashed bg-card p-4 text-sm text-muted-foreground">
            <BedDouble className="size-5 shrink-0" aria-hidden />
            No guest is checked in. Check a guest in to charge room service to the room.
          </div>
        ) : (
          <ul className="grid gap-2 lg:grid-cols-2">
            {inHouse.map((r) => (
              <StayCard key={r.id} row={r} />
            ))}
          </ul>
        )}
      </section>

      {owed.length > 0 ? (
        <section aria-labelledby="rooms-owed">
          <h2 id="rooms-owed" className="mb-2 text-sm font-semibold">
            Checked out, not paid yet <span className="font-normal text-muted-foreground">· {formatINR(owedTotal)}</span>
          </h2>
          <ul className="grid gap-2 lg:grid-cols-2">
            {owed.map((r) => (
              <StayCard key={r.id} row={r} />
            ))}
          </ul>
        </section>
      ) : null}

      {done.length > 0 ? (
        <section aria-labelledby="rooms-done">
          <h2 id="rooms-done" className="mb-2 text-sm font-semibold text-muted-foreground">
            Checked out in the last 30 days
          </h2>
          <ul className="grid gap-2 lg:grid-cols-2">
            {done.map((r) => (
              <StayCard key={r.id} row={r} />
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
