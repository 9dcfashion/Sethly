"use client";

import { useMemo, useState } from "react";
import { Equal, Lock, Minus, Plus, RotateCcw, Share2, Undo2, UserPlus, X } from "lucide-react";
import { VegMark } from "@/components/restaurant/veg-mark";
import { Button } from "@/components/ui/button";
import { formatINR, formatQty } from "@/lib/money";
import type { OrderBillOptions } from "@/lib/restaurant/bill";
import { computeOrderBill } from "@/lib/restaurant/bill";
import { itemDisplayName } from "@/lib/restaurant/labels";
import { MAX_BILL_NO } from "@/lib/restaurant/types";
import { paidBillNos, splitBills, type BillLink } from "@/lib/settle/split";
import { applySplitAction } from "@/lib/table-bills/actions";
import { splitDraftInput } from "@/lib/table-bills/split-input";
import {
  allOnOne,
  allocOf,
  applyDraft,
  balanceShares,
  dishGroups,
  dishLines,
  draftFrom,
  freeBillNumbers,
  fromMilli,
  groupGiveOne,
  groupMilliOnBill,
  groupShare,
  groupTakeOne,
  groupTotalMilli,
  groupWholeOn,
  splitEqually,
  type DishGroup,
  type SplitDraft,
  type SplitRow,
} from "@/lib/table-bills/split-plan";
import type { FoodType } from "@/lib/types/db";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";
import { cn } from "@/lib/utils";

/** What the split screen needs of an order line (a settle item with its split columns fits). */
export type SplitEditorItem = SplitRow & { note?: string | null };

function sameAlloc(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Lines whose place changed since the screen opened (only those are sent). */
function changedLines(draft: SplitDraft, initial: SplitDraft): SplitDraft {
  const out: SplitDraft = {};
  for (const [key, alloc] of Object.entries(draft)) if (!sameAlloc(alloc, initial[key])) out[key] = alloc;
  return out;
}

function guestLabel(bill: number): string {
  return `Guest ${bill}`;
}

/**
 * Split a table's bill on one screen: guests across the top, the dishes below.
 * Pick a guest, then tap what they had: each tap gives them one (3 coffees →
 * one each in two taps), − gives one back, "Share" splits a dish between every
 * guest (one dal for 3 → a third each), and "Split equally" shares the whole
 * order. Totals update as you tap; nothing is saved until "Save split", which
 * writes everything in one go. Keys 1–9 pick a guest.
 */
export function SplitEditor({
  orderId,
  items,
  links,
  options,
  foodTypes,
  guestCount,
  onDone,
}: {
  orderId: string;
  items: readonly SplitEditorItem[];
  links: readonly BillLink[];
  /** How the bills are priced (discounts, service charge, tax). */
  options: OrderBillOptions;
  foodTypes: Record<string, FoodType | null>;
  /** Guests at the table (orders.guests), to open with that many. */
  guestCount: number | null;
  onDone: () => void;
}) {
  const { run, pending } = useAction();
  const router = useRouter();
  const paid = useMemo(() => paidBillNos(links), [links]);
  const lines = useMemo(() => dishLines(items, paid), [items, paid]);
  const initial = useMemo(() => draftFrom(lines), [lines]);
  const [draft, setDraft] = useState<SplitDraft>(initial);
  const [error, setError] = useState<string | null>(null);

  const preview = useMemo(() => applyDraft([...items], draft, paid), [items, draft, paid]);
  const priced = useMemo(() => splitBills(preview, links, options), [preview, links, options]);
  const usedBills = priced.ok ? priced.bills.map((b) => b.billNo) : [];

  // Guests: every bill in use, plus empty ones the cashier added (opens with the table's guest count).
  const [added, setAdded] = useState<number[]>(() => freeBillNumbers(Math.min(Math.max(guestCount ?? 2, 2), MAX_BILL_NO), paid));
  const guests = [...new Set([...usedBills, ...added, ...paid])].sort((a, b) => a - b);
  const openGuests = guests.filter((g) => !paid.has(g));
  // Everything starts on the first guest, so the second is picked first.
  const [active, setActive] = useState<number>(() => openGuests[1] ?? openGuests[0] ?? 1);
  const activeGuest = openGuests.includes(active) ? active : (openGuests[0] ?? 1);

  const groups = dishGroups(lines, draft);
  const totals = new Map(priced.ok ? priced.bills.map((b) => [b.billNo, b.bill.totals.totalPaise]) : []);
  const counts = new Map(priced.ok ? priced.bills.map((b) => [b.billNo, b.itemIds.length]) : []);
  const changed = changedLines(draft, initial);
  const dirty = Object.keys(changed).length > 0;
  const unsplit = computeOrderBill(preview, { ...options, billNo: null }).totals.totalPaise;
  const allBills = priced.ok ? priced.bills.reduce((sum, b) => sum + b.bill.totals.totalPaise, 0) : 0;

  // Bills round to the rupee one by one: pick near-even shares so they add up to the one bill (D02).
  function totalsFor(d: SplitDraft) {
    const view = applyDraft([...items], d, paid);
    const bills = splitBills(view, links, options);
    if (!bills.ok) return null;
    const split = bills.bills.reduce((sum, b) => sum + b.bill.totals.totalPaise, 0);
    return { split, whole: computeOrderBill(view, { ...options, billNo: null }).totals.totalPaise };
  }

  function update(next: SplitDraft) {
    setDraft(balanceShares(lines, next, totalsFor));
    setError(null);
  }

  function addGuest() {
    const next = freeBillNumbers(MAX_BILL_NO, paid).find((b) => !guests.includes(b));
    if (next === undefined) return;
    setAdded((list) => [...list, next]);
    setActive(next);
  }

  function removeGuest(bill: number) {
    // Only an empty guest the cashier added can go.
    setAdded((list) => list.filter((b) => b !== bill));
    if (active === bill) setActive(openGuests.find((g) => g !== bill) ?? 1);
  }

  // The highest empty guest the cashier added (what "one guest less" takes away).
  const removable = [...openGuests].reverse().find((g) => added.includes(g) && !counts.get(g));

  function save() {
    if (!dirty) return onDone();
    run(() => applySplitAction({ ...splitDraftInput(orderId, changed), seen: items.map((i) => i.id) }), {
      silentError: true,
      success: "Split saved. Each guest can pay now.",
      onSuccess: () => onDone(),
      onError: (message) => {
        setError(message);
        // Dishes were added on another device: load them so the cashier can place them.
        if (/were added|was added|just changed/.test(message)) router.refresh();
      },
    });
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.target instanceof HTMLInputElement) return;
    const n = Number(e.key);
    if (Number.isInteger(n) && n >= 1 && n <= 9 && openGuests.includes(n)) {
      setActive(n);
      e.preventDefault();
    }
  }

  const equalCount = Math.max(openGuests.length, 2);

  return (
    <section className="grid gap-3" aria-label="Split the bill" onKeyDown={onKeyDown}>
      {/* ── How ─────────────────────────────────────────────────── */}
      <div className="grid gap-2 rounded-xl border border-dashed bg-card px-4 py-3 text-sm">
        <p className="text-muted-foreground">
          Everything starts on Guest 1. Pick a guest, then tap what they had. <span className="font-medium text-foreground">Share</span> splits one dish
          between everyone.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" className="h-11" disabled={pending} onClick={() => update(splitEqually(lines, freeBillNumbers(equalCount, paid)))}>
            <Equal aria-hidden /> Split equally
          </Button>
          <div className="flex items-center rounded-lg border" role="group" aria-label="Number of guests">
            <Button
              type="button"
              variant="ghost"
              className="h-11 w-11"
              aria-label="One guest less"
              disabled={pending || openGuests.length <= 2 || removable === undefined}
              onClick={() => removable !== undefined && removeGuest(removable)}
            >
              <Minus aria-hidden />
            </Button>
            <span className="tabular min-w-16 text-center text-sm font-medium">{equalCount} guests</span>
            <Button type="button" variant="ghost" className="h-11 w-11" aria-label="One guest more" disabled={pending || guests.length >= MAX_BILL_NO} onClick={addGuest}>
              <Plus aria-hidden />
            </Button>
          </div>
          {usedBills.length > 1 ? (
            <Button type="button" variant="ghost" className="h-11" disabled={pending} onClick={() => update(allOnOne(lines, openGuests[0] ?? 1))}>
              <Undo2 aria-hidden /> One bill
            </Button>
          ) : null}
        </div>
      </div>

      {/* ── Guests ──────────────────────────────────────────────── */}
      <div className="-mx-4 overflow-x-auto px-4 pb-1 sm:mx-0 sm:px-0">
        <div className="flex gap-2" role="radiogroup" aria-label="Guests">
          {guests.map((bill) => {
            const isPaid = paid.has(bill);
            const selected = bill === activeGuest && !isPaid;
            const total = totals.get(bill) ?? 0;
            const empty = !counts.get(bill);
            return (
              <div key={bill} className="relative shrink-0">
                <button
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={isPaid}
                  onClick={() => setActive(bill)}
                  className={cn(
                    "flex h-16 min-w-28 flex-col items-start justify-center rounded-lg border px-3.5 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                    selected ? "border-navy bg-navy text-white" : "bg-card hover:bg-muted",
                    isPaid && "opacity-60",
                  )}
                >
                  <span className="flex items-center gap-1 text-xs font-medium opacity-80">
                    {isPaid ? <Lock className="size-3" aria-hidden /> : null}
                    {guestLabel(bill)}
                    {bill <= 9 ? <kbd className="hidden text-[10px] opacity-60 lg:inline">· {bill}</kbd> : null}
                  </span>
                  <span className="tabular text-sm font-semibold">{isPaid ? "Paid" : empty ? "Nothing yet" : formatINR(total)}</span>
                </button>
                {empty && !isPaid && added.includes(bill) && openGuests.length > 2 ? (
                  <button
                    type="button"
                    aria-label={`Remove ${guestLabel(bill)}`}
                    onClick={() => removeGuest(bill)}
                    className="absolute -top-1.5 -right-1.5 flex size-6 items-center justify-center rounded-full border bg-background text-muted-foreground shadow-sm hover:text-foreground"
                  >
                    <X className="size-3.5" aria-hidden />
                  </button>
                ) : null}
              </div>
            );
          })}
          {guests.length < MAX_BILL_NO ? (
            <button
              type="button"
              onClick={addGuest}
              disabled={pending}
              className="flex h-16 min-w-24 shrink-0 flex-col items-center justify-center gap-0.5 rounded-lg border border-dashed text-xs font-semibold text-muted-foreground hover:bg-muted"
            >
              <UserPlus className="size-4" aria-hidden /> Guest
            </button>
          ) : null}
        </div>
      </div>

      {/* ── Dishes ──────────────────────────────────────────────── */}
      <ul className="divide-y overflow-hidden rounded-xl border bg-card" aria-label={`Dishes. Tapping one gives it to ${guestLabel(activeGuest)}`}>
        {groups.map((group) => (
          <DishRow
            key={group.key}
            group={group}
            draft={draft}
            guests={guests}
            active={activeGuest}
            openGuests={openGuests}
            foodType={group.lines[0].head.product_id ? foodTypes[group.lines[0].head.product_id] : null}
            disabled={pending}
            onChange={update}
          />
        ))}
      </ul>

      {/* ── Totals and save ─────────────────────────────────────── */}
      <div className="sticky bottom-0 z-10 -mx-4 grid gap-2 border-t bg-background/95 px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur sm:mx-0 sm:rounded-xl sm:border">
        {priced.ok && priced.bills.length > 1 ? (
          <p className="tabular text-sm" aria-live="polite">
            <span className="font-medium">{priced.bills.length} bills: </span>
            {priced.bills.map((b) => formatINR(b.bill.totals.totalPaise)).join(" + ")} = <span className="font-semibold">{formatINR(allBills)}</span>
            {allBills !== unsplit ? (
              <span className="block text-xs text-muted-foreground">
                One bill would be {formatINR(unsplit)}: each bill rounds to the rupee on its own.
              </span>
            ) : null}
          </p>
        ) : null}
        {!priced.ok ? <p className="text-sm text-destructive">{priced.error}</p> : null}
        {error ? (
          <p className="flex flex-wrap items-center gap-2 text-sm text-destructive" role="alert">
            {error}
            <Button type="button" variant="link" className="h-auto p-0" onClick={() => update(initial)}>
              <RotateCcw aria-hidden /> Start again
            </Button>
          </p>
        ) : null}
        <div className="flex gap-2">
          <Button type="button" variant="outline" className="h-12 flex-1 sm:flex-none" disabled={pending} onClick={onDone}>
            Cancel
          </Button>
          <Button type="button" variant="brand" className="h-12 flex-1" disabled={pending || !priced.ok} aria-busy={pending} onClick={save}>
            {pending ? "Saving…" : dirty ? "Save split" : "Done"}
          </Button>
        </div>
      </div>
    </section>
  );
}

/** One dish: how many each guest has, + / − for the guest picked, and Share. */
function DishRow({
  group,
  draft,
  guests,
  active,
  openGuests,
  foodType,
  disabled,
  onChange,
}: {
  group: DishGroup;
  draft: SplitDraft;
  guests: readonly number[];
  active: number;
  openGuests: readonly number[];
  foodType: FoodType | null | undefined;
  disabled: boolean;
  onChange: (draft: SplitDraft) => void;
}) {
  const head = group.lines[0].head;
  const locked = group.lines.some((l) => l.locked);
  const comp = group.lines.some((l) => l.comp);
  const shared = group.lines.length === 1 && (draft[group.key] ?? allocOf(group.lines[0])).mode === "share";
  const total = groupTotalMilli(group);
  const mine = groupMilliOnBill(group, draft, active);
  const holders = guests
    .map((bill) => ({ bill, milli: groupMilliOnBill(group, draft, bill) }))
    .filter((h) => h.milli > 0);
  const name = itemDisplayName(head);
  const canShare = !locked && !comp && openGuests.length >= 2 && !shared;
  const give = () => onChange(groupGiveOne(draft, group, active));

  return (
    <li className={cn("grid gap-2 px-4 py-3", locked && "opacity-70")}>
      <div className="flex items-start gap-2.5">
        <span className="mt-1 flex w-4 shrink-0 justify-center">
          <VegMark type={foodType ?? null} />
        </span>
        <button
          type="button"
          className="min-w-0 flex-1 text-left outline-none focus-visible:underline disabled:cursor-default"
          disabled={disabled || locked || mine === total}
          onClick={give}
          aria-label={`${name}: give one to Guest ${active}`}
        >
          <span className="block leading-snug font-medium">
            {name}
            {comp ? <span className="ml-1.5 text-xs font-normal text-emerald-700">Free</span> : null}
          </span>
          <span className="tabular block text-xs text-muted-foreground">
            {formatQty(fromMilli(total))} in all
            {holders.length > 0
              ? ` · ${holders.map((h) => `G${h.bill} ${shared ? "share" : formatQty(fromMilli(h.milli))}`).join(" · ")}`
              : ""}
          </span>
          {head.note ? <span className="block text-xs text-muted-foreground italic">“{head.note}”</span> : null}
        </button>

        {locked ? (
          <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
            <Lock className="size-3.5" aria-hidden /> Paid
          </span>
        ) : shared ? (
          <Button type="button" variant="outline" size="sm" className="h-11 shrink-0" disabled={disabled} onClick={() => onChange(groupWholeOn(draft, group, active))}>
            Only G{active}
          </Button>
        ) : (
          <div className="flex shrink-0 items-center rounded-lg border" role="group" aria-label={`${name} for Guest ${active}`}>
            <Button
              type="button"
              variant="ghost"
              className="h-11 w-11"
              aria-label={`One ${name} less for Guest ${active}`}
              disabled={disabled || mine <= 0}
              onClick={() => onChange(groupTakeOne(draft, group, active, openGuests))}
            >
              <Minus aria-hidden />
            </Button>
            <span className="tabular min-w-8 text-center text-sm font-semibold" aria-live="polite">
              {formatQty(fromMilli(mine))}
            </span>
            <Button
              type="button"
              variant="ghost"
              className="h-11 w-11"
              aria-label={`One more ${name} for Guest ${active}`}
              disabled={disabled || mine >= total}
              onClick={give}
            >
              <Plus aria-hidden />
            </Button>
          </div>
        )}
      </div>

      {shared ? (
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 pl-6.5 text-xs text-muted-foreground">
          <Share2 className="size-3.5" aria-hidden />
          Shared by {holders.length}. Tap the dish to add or take out Guest {active}.
        </p>
      ) : canShare ? (
        <div className="pl-6.5">
          <Button type="button" variant="ghost" size="sm" className="h-9 px-2 text-muted-foreground" disabled={disabled} onClick={() => onChange(groupShare(draft, group, openGuests))}>
            <Share2 aria-hidden /> Share between all {openGuests.length}
          </Button>
        </div>
      ) : null}
    </li>
  );
}
