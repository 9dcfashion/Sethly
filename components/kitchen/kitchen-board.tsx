"use client";

import { useEffect, useEffectEvent, useOptimistic, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Ban, ChefHat, CircleCheckBig, Tv } from "lucide-react";
import { toast } from "sonner";
import { EmptyState } from "@/components/shared/empty-state";
import { Button } from "@/components/ui/button";
import { ackKitchenCancelsAction } from "@/lib/both/actions";
import {
  applyCancelSeen,
  applyItemStatus,
  bumpItemIds,
  cancelledItemIds,
  nextItemStatus,
  orderReadyItemIds,
  readyItemIds,
  resolveStation,
  splitTickets,
  ticketElapsedMs,
  ticketsForStation,
  timerTone,
  unseenCancelIds,
  unseenTicketIds,
  type KdsItem,
  type KdsStation,
  type KdsTicket,
} from "@/lib/kitchen/tickets";
import { handOverOrderAction, setItemStatusAction } from "@/lib/restaurant/actions";
import { CannotMakeDialog } from "@/components/cafe/cannot-make-dialog";
import { kitchenCannotMakeAction } from "@/lib/cafe/actions";
import { partIds } from "@/lib/cafe/kds-parts";
import { orderTitle } from "@/lib/restaurant/labels";
import { useOutletLive, type LiveTable } from "@/lib/restaurant/realtime";
import type { OrderMenu, SettableItemStatus } from "@/lib/restaurant/types";
import { useAction } from "@/lib/use-action";
import { cn } from "@/lib/utils";
import { BackToApp, FullscreenButton, LiveStatus, OfflineBanner, OutletSelect, ScreenClock, SoundButton, screenButtonClass } from "./screen-chrome";
import { SoldOutPanel } from "./sold-out-panel";
import { StationTabs } from "./station-tabs";
import { ReadyTicketCard, TicketCard } from "./ticket-card";
import { useChime } from "./use-chime";
import { useKitchenClock } from "./use-clock";
import { useWakeLock } from "./use-screen";

const LIVE_TABLES: readonly LiveTable[] = ["orders", "order_items", "kots"];
/** A ticket glows for this long after it arrives. */
const FRESH_MS = 20_000;
const SOUND_KEY = "sethly:kitchen-sound";
const STATION_KEY = "sethly:kitchen-station:";

interface StatusChange {
  ids: string[];
  status: SettableItemStatus;
  at: string;
}

/** The cook tapped "Seen" on cancelled dishes. */
interface SeenChange {
  ids: string[];
  status: "seen";
}

/** Change one query parameter without a server round trip (Next keeps useSearchParams in step). */
function replaceParam(key: string, value: string | null) {
  const url = new URL(window.location.href);
  if (value) url.searchParams.set(key, value);
  else url.searchParams.delete(key);
  window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
}

function readSavedStation(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function saveStation(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Private windows may refuse storage; the URL still remembers the station.
  }
}

function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export interface KitchenBoardProps {
  businessId: string;
  /** `counterService`: the outlet takes counter / token orders, so the pickup screen is useful. */
  outlet: { id: string; name: string; alertMinutes: number; counterService: boolean };
  /** Restaurant outlets the user can switch between. */
  outlets: Array<{ id: string; name: string }>;
  tickets: KdsTicket[];
  serverNow: number;
  stations: KdsStation[];
  /** `failed`: the menu could not be read for the open panel (the board itself still loaded). */
  soldOut: { open: boolean; menu: OrderMenu | null; failed?: boolean; canView: boolean };
}

/**
 * The kitchen display: every KOT still in the kitchen as a card, oldest first,
 * live across devices. Tap an item to move it along (new → cooking → ready),
 * "All ready" to finish a ticket; finished tickets wait in the Ready tray until
 * they are served or handed over.
 */
export function KitchenBoard({ businessId, outlet, outlets, tickets, serverNow, stations, soldOut }: KitchenBoardProps) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const stationParam = searchParams.get("station");
  const station = resolveStation(stationParam, stations);
  const stationKey = `${STATION_KEY}${businessId}`;

  const now = useKitchenClock(serverNow);
  const chime = useChime(SOUND_KEY);
  useWakeLock();
  const { live } = useOutletLive({ outletId: outlet.id, tables: LIVE_TABLES, onChange: () => router.refresh() });

  const [board, applyChange] = useOptimistic(tickets, (state: KdsTicket[], change: StatusChange | SeenChange) =>
    change.status === "seen" ? applyCancelSeen(state, change.ids) : applyItemStatus(state, change.ids, change.status, change.at),
  );
  const { run, pending } = useAction();
  const [panelOpen, setPanelOpen] = useState(soldOut.open);
  /** The dish the cook says cannot be made (dialog open). */
  const [cannot, setCannot] = useState<KdsItem | null>(null);
  const flashRef = useRef<HTMLDivElement>(null);
  const seenRef = useRef<Set<string> | null>(null);
  const seenCancelsRef = useRef<Set<string> | null>(null);

  // No station in the link: open the one this device used last.
  useEffect(() => {
    if (stationParam !== null) return;
    const saved = readSavedStation(stationKey);
    if (saved && stations.some((s) => s.id === saved)) replaceParam("station", saved);
  }, [stationParam, stationKey, stations]);

  const announce = useEffectEvent(() => {
    chime.play("ticket");
    if (!prefersReducedMotion()) {
      flashRef.current?.animate([{ opacity: 0 }, { opacity: 0.5 }, { opacity: 0 }, { opacity: 0.5 }, { opacity: 0 }], {
        duration: 1200,
        easing: "ease-out",
      });
    }
  });

  // A KOT this screen has not seen before (and that belongs to its station): chime and flash.
  useEffect(() => {
    const seen = seenRef.current;
    seenRef.current = new Set(tickets.map((t) => t.kot_id));
    if (!seen) return;
    const fresh = new Set(unseenTicketIds(seen, tickets));
    if (fresh.size === 0) return;
    if (ticketsForStation(tickets, station, stations).some((t) => fresh.has(t.kot_id) && !t.all_ready)) announce();
  }, [tickets, station, stations]);

  // A dish cancelled after the kitchen got it (for this station): chime and flash, so the cook stops.
  useEffect(() => {
    const seen = seenCancelsRef.current;
    seenCancelsRef.current = new Set(tickets.flatMap((t) => cancelledItemIds(t)));
    if (!seen) return;
    if (unseenCancelIds(seen, ticketsForStation(tickets, station, stations)).length > 0) announce();
  }, [tickets, station, stations]);

  function onError(error: string) {
    toast.error(/cannot be marked/i.test(error) ? "Another screen changed this ticket. Showing the latest." : error);
    router.refresh();
  }

  function change(ids: string[], status: SettableItemStatus, success?: string) {
    if (ids.length === 0) return;
    run(
      () => {
        applyChange({ ids, status, at: new Date().toISOString() });
        return setItemStatusAction({ item_ids: ids, status });
      },
      { success, silentError: true, onError },
    );
  }

  function pickStation(id: string | null) {
    saveStation(stationKey, id ?? "all");
    replaceParam("station", id);
  }

  function setPanel(open: boolean) {
    setPanelOpen(open);
    // The menu is read only while the panel is open, so live refreshes stay light the rest of the time.
    const url = new URL(window.location.href);
    if (open) url.searchParams.set("panel", "sold-out");
    else url.searchParams.delete("panel");
    router.replace(`${url.pathname}${url.search}`, { scroll: false });
  }

  const onItemTap = (item: KdsItem) => {
    const next = nextItemStatus(item.status);
    // Parts of one dish (split bills) move together.
    if (next) change(partIds(item), next);
  };
  const onCannotMakeConfirm = (args: { strikes: Array<{ itemIds: string[]; quantity: number | null }>; reason: string; soldOut: boolean }) => {
    run(async () => {
      // Usually one call; a dish split over bills can need a second (part of one line).
      let result = await kitchenCannotMakeAction({ item_ids: args.strikes[0].itemIds, quantity: args.strikes[0].quantity, reason: args.reason, sold_out: args.soldOut });
      for (const s of args.strikes.slice(1)) {
        if (!result.ok) break;
        result = await kitchenCannotMakeAction({ item_ids: s.itemIds, quantity: s.quantity, reason: args.reason, sold_out: args.soldOut });
      }
      return result;
    }, {
      success: "Taken off the bill. The waiter is told.",
      onSuccess: () => {
        setCannot(null);
        router.refresh();
      },
      silentError: true,
      onError,
    });
  };
  const onBump = (ticket: KdsTicket) => change(bumpItemIds(ticket), "ready");
  const onSeen = (ticket: KdsTicket) => {
    const ids = cancelledItemIds(ticket);
    if (ids.length === 0) return;
    run(
      () => {
        applyChange({ ids, status: "seen" });
        return ackKitchenCancelsAction({ item_ids: ids });
      },
      { silentError: true, onError },
    );
  };
  const onRecall = (ticket: KdsTicket) => change(readyItemIds(ticket), "preparing", `${orderTitle(ticket)} is back on the board`);

  /** A token order with nothing else of it still cooking anywhere in the kitchen. */
  const canHandOver = (ticket: KdsTicket) =>
    !ticket.table_name &&
    !board.some((t) => t.order_id === ticket.order_id && t.items.some((i) => i.status === "sent" || i.status === "preparing"));

  const onDone = (ticket: KdsTicket) => {
    if (!canHandOver(ticket)) {
      change(readyItemIds(ticket), "served", `${orderTitle(ticket)} served`);
      return;
    }
    const ids = orderReadyItemIds(board, ticket.order_id);
    run(
      () => {
        applyChange({ ids, status: "served", at: new Date().toISOString() });
        return handOverOrderAction({ order_id: ticket.order_id });
      },
      { success: `${orderTitle(ticket)} handed over`, silentError: true, onError },
    );
  };

  const visible = ticketsForStation(board, station, stations);
  const { cooking, ready } = splitTickets(visible);
  const counts: Record<string, number> = { all: splitTickets(board).cooking.length };
  for (const s of stations) counts[s.id] = splitTickets(ticketsForStation(board, s.id, stations)).cooking.length;
  const lateCount = cooking.filter((t) => timerTone(ticketElapsedMs(t, now), outlet.alertMinutes) === "late").length;
  const stationName = station ? stations.find((s) => s.id === station)?.name : null;

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-navy text-white">
      <div ref={flashRef} aria-hidden className="pointer-events-none fixed inset-0 z-40 bg-saffron opacity-0" />

      <header className="shrink-0 border-b border-white/10 px-2 py-2 sm:px-4">
        <div className="flex items-center gap-2">
          <BackToApp />
          <div className="min-w-0">
            <h1 className="text-lg leading-tight font-black sm:text-xl">Kitchen</h1>
            {outlets.length > 1 ? (
              <OutletSelect outlets={outlets} activeId={outlet.id} />
            ) : (
              <p className="truncate text-sm text-white/70">{outlet.name}</p>
            )}
          </div>
          <div className="ml-3 hidden items-center gap-2 md:flex">
            <span className="rounded-full bg-white/10 px-3 py-1 text-sm font-bold">
              <span className="tabular">{cooking.length}</span> cooking
            </span>
            {lateCount > 0 ? (
              <span className="rounded-full bg-orange-600 px-3 py-1 text-sm font-black">
                <span className="tabular">{lateCount}</span> late
              </span>
            ) : null}
          </div>
          <div className="ml-auto flex items-center gap-2">
            <LiveStatus live={live} compact />
            <ScreenClock now={now} className="hidden px-1 sm:inline" />
            <SoundButton chime={chime} compact />
            <button type="button" onClick={() => setPanel(true)} className={screenButtonClass} aria-label="Sold out dishes">
              <Ban className="size-5" aria-hidden />
              <span className="hidden md:inline">Sold out</span>
            </button>
            {outlet.counterService ? (
              <Link href="/app/pickup" className={cn(screenButtonClass, "hidden md:inline-flex")} aria-label="Open the pickup screen">
                <Tv className="size-5" aria-hidden />
                <span className="hidden xl:inline">Pickup screen</span>
              </Link>
            ) : null}
            <span className="hidden sm:contents">
              <FullscreenButton />
            </span>
          </div>
        </div>
        {stations.length > 0 ? (
          <div className="mt-2">
            <StationTabs stations={stations} active={station} counts={counts} onPick={pickStation} />
          </div>
        ) : null}
      </header>
      <OfflineBanner />

      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        <main className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-3 sm:p-4" aria-label="Tickets being cooked">
          {cooking.length > 0 ? (
            <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,18rem),1fr))] items-start gap-3 sm:gap-4">
              {cooking.map((ticket) => (
                <TicketCard
                  key={ticket.kot_id}
                  ticket={ticket}
                  now={now}
                  alertMinutes={outlet.alertMinutes}
                  fresh={now > 0 && now - Date.parse(ticket.created_at) < FRESH_MS}
                  onItemTap={onItemTap}
                  onBump={onBump}
                  onSeen={onSeen}
                  onCannotMake={setCannot}
                />
              ))}
            </div>
          ) : ready.length > 0 ? (
            <div className="flex h-full min-h-48 flex-col items-center justify-center gap-2 text-center">
              <CircleCheckBig className="size-12 text-emerald-400" aria-hidden />
              <p className="text-xl font-bold">All caught up</p>
              <p className="text-white/70">Finished tickets are in the Ready tray until they go out.</p>
            </div>
          ) : (
            <EmptyState
              icon={ChefHat}
              title="No tickets — new orders appear here instantly"
              description={
                (stationName ? `Showing ${stationName} only. ` : "") +
                (chime.on
                  ? "Keep this screen open. A chime plays for every new KOT."
                  : "Keep this screen open, and turn on sound to hear a chime for every new KOT.")
              }
              action={
                chime.on ? null : (
                  <Button variant="brand" size="lg" onClick={chime.enable}>
                    Turn on sound
                  </Button>
                )
              }
              className="mx-auto mt-4 max-w-lg border-white/20 bg-white text-navy sm:mt-10"
            />
          )}
        </main>

        {ready.length > 0 ? (
          <aside
            aria-label="Ready tray"
            className="shrink-0 border-t border-white/10 bg-black/20 lg:flex lg:w-80 lg:flex-col lg:border-t-0 lg:border-l"
          >
            <h2 className="flex items-center justify-between px-3 pt-2.5 text-sm font-black tracking-wide text-emerald-300 uppercase lg:py-3">
              <span>Ready</span>
              <span className="tabular rounded-full bg-emerald-600 px-2.5 py-0.5 text-white">{ready.length}</span>
            </h2>
            <div
              className={cn(
                "flex gap-3 overflow-x-auto p-3 [scrollbar-width:thin]",
                "lg:min-h-0 lg:flex-1 lg:flex-col lg:overflow-x-visible lg:overflow-y-auto lg:pt-0",
              )}
            >
              {ready.map((ticket) => (
                <ReadyTicketCard
                  key={ticket.kot_id}
                  ticket={ticket}
                  now={now}
                  handOver={canHandOver(ticket)}
                  onRecall={onRecall}
                  onDone={onDone}
                />
              ))}
            </div>
          </aside>
        ) : null}
      </div>

      <SoldOutPanel
        open={panelOpen}
        onOpenChange={setPanel}
        menu={soldOut.menu}
        failed={!!soldOut.failed}
        onRetry={() => router.refresh()}
        canView={soldOut.canView}
      />
      <CannotMakeDialog
        item={cannot}
        pending={pending}
        onOpenChange={(open) => !open && setCannot(null)}
        onConfirm={onCannotMakeConfirm}
      />
    </div>
  );
}
