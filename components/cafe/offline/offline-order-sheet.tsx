"use client";

import { useState } from "react";
import { ChefHat, Minus, Plus, ShoppingBag, Trash2, UtensilsCrossed, WifiOff, X } from "lucide-react";
import { toast } from "sonner";
import { DishDialog, type DishEntry } from "@/components/orders/dish-dialog";
import { MenuPicker } from "@/components/orders/menu-picker";
import { closePrintWindow, openBlankPrintWindow } from "@/components/orders/print-window";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { addLine, kotWhere, linesTotal, offlineKotHtml, stepLine } from "@/lib/cafe/offline/queue";
import type { OfflineKot, OfflineKotDraft, OfflineKotLine, OfflinePaid, OfflineTable } from "@/lib/cafe/offline/types";
import { formatQty } from "@/lib/money";
import { formatPrice, needsChoice } from "@/lib/orders/picker";
import type { MenuDish, OrderMenu } from "@/lib/restaurant/types";
import { cn } from "@/lib/utils";

/** A running order the dishes are for (opened from its order screen). */
export interface OfflineTarget {
  orderId: string;
  orderNo: number;
  orderType: "dine_in" | "takeaway";
  tableId: string | null;
  tableName: string | null;
  customerName: string | null;
}

/** Write the slip into the window opened inside the tap; it prints itself. */
function printKot(win: Window | null, kot: OfflineKot, outletName: string): boolean {
  if (!win || win.closed) return false;
  try {
    win.document.open();
    win.document.write(offlineKotHtml(kot, outletName));
    win.document.close();
    return true;
  } catch {
    return false;
  }
}

/**
 * Taking an order with no internet: where it goes (a table or takeaway), the
 * dishes from the menu saved on this tablet, then "Send KOT": the KOT prints
 * here with the tablet's own number and waits on the tablet until the internet
 * is back, when it reaches the kitchen screen and the orders board by itself.
 */
export function OfflineOrderSheet({
  open,
  onClose,
  menu,
  tables,
  target,
  outletName,
  takenBy,
  onSend,
}: {
  open: boolean;
  onClose: () => void;
  menu: OrderMenu | null;
  tables: OfflineTable[];
  target: OfflineTarget | null;
  outletName: string;
  takenBy: string | null;
  onSend: (draft: OfflineKotDraft, printed: boolean) => Promise<OfflineKot | null>;
}) {
  const [where, setWhere] = useState<{ type: "dine_in" | "takeaway"; table: OfflineTable | null } | null>(null);
  const [guest, setGuest] = useState("");
  const [lines, setLines] = useState<OfflineKotLine[]>([]);
  const [dish, setDish] = useState<MenuDish | null>(null);
  const [paid, setPaid] = useState<OfflinePaid["mode"] | null>(null);
  const [sending, setSending] = useState(false);

  if (!open) return null;

  const dest = target
    ? { type: target.orderType, table: target.tableId ? { id: target.tableId, name: target.tableName ?? "", area: null, orderId: target.orderId, orderNo: target.orderNo } : null }
    : where;
  const total = linesTotal(lines);
  const quantities = new Map<string, number>();
  for (const l of lines) quantities.set(l.productId, (quantities.get(l.productId) ?? 0) + l.quantity);

  function reset() {
    setWhere(null);
    setGuest("");
    setLines([]);
    setPaid(null);
  }

  function close() {
    if (lines.length > 0 && !window.confirm("Leave this order? The dishes you picked are not sent.")) return;
    reset();
    onClose();
  }

  function pick(d: MenuDish) {
    if (d.sold_out) return;
    if (needsChoice(d)) {
      setDish(d);
      return;
    }
    setLines((prev) =>
      addLine(prev, {
        productId: d.id,
        name: d.name,
        quantity: 1,
        modifierIds: [],
        modifierNames: [],
        note: null,
        pricePaise: d.sale_price_paise,
        clientUuid: crypto.randomUUID(),
      }),
    );
  }

  async function addEntry(entry: DishEntry): Promise<boolean> {
    const base = dish;
    const variant = base?.variants.find((v) => v.id === entry.product_id);
    const mods = (menu?.modifier_groups ?? []).flatMap((g) => g.modifiers).filter((m) => entry.modifier_ids.includes(m.id));
    setLines((prev) =>
      addLine(prev, {
        productId: entry.product_id,
        name: entry.label,
        quantity: Number(entry.quantity) || 1,
        modifierIds: entry.modifier_ids,
        modifierNames: mods.map((m) => m.name),
        note: entry.note,
        pricePaise: (variant?.sale_price_paise ?? base?.sale_price_paise ?? 0) + mods.reduce((s, m) => s + (m.price_paise ?? 0), 0),
        clientUuid: entry.client_uuid,
      }),
    );
    return true;
  }

  async function send() {
    if (!dest || lines.length === 0 || sending) return;
    // Opened inside the tap, or the browser blocks it.
    const win = openBlankPrintWindow("Printing the KOT…");
    setSending(true);
    try {
      const draft: OfflineKotDraft = {
        orderType: dest.type,
        tableId: dest.table?.id ?? null,
        tableName: dest.table?.name ?? null,
        orderId: target?.orderId ?? dest.table?.orderId ?? null,
        orderNo: target?.orderNo ?? dest.table?.orderNo ?? null,
        customerName: target?.customerName ?? (guest.trim() || null),
        note: null,
        lines,
        paid: paid && dest.type === "takeaway" ? { mode: paid, amountPaise: total } : null,
        takenBy,
      };
      const kot = await onSend(draft, !!win);
      if (!kot) {
        closePrintWindow(win);
        toast.error("This browser cannot keep orders offline. Write the KOT by hand and enter it when you are back online.");
        return;
      }
      const printed = printKot(win, kot, outletName);
      toast.success(`KOT ${kot.label} saved on this tablet`, {
        description: printed ? "It is printing now. It reaches the kitchen screen when the internet is back." : "Your browser blocked the print window: read it out to the kitchen.",
      });
      reset();
      onClose();
    } finally {
      setSending(false);
    }
  }

  return (
    <div role="dialog" aria-modal="true" aria-label="Offline order" className="fixed inset-0 z-50 flex flex-col bg-canvas">
      <div className="flex shrink-0 items-center gap-2 border-b bg-background px-2 py-2 sm:px-3">
        <Button variant="ghost" size="icon" className="size-11" aria-label="Close" onClick={close}>
          <X aria-hidden />
        </Button>
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-lg leading-tight font-bold">{dest ? kotWhere({ orderType: dest.type, tableName: dest.table?.name ?? null, customerName: target?.customerName ?? (guest || null), orderNo: null }) : "New order"}</h2>
          <p className="flex items-center gap-1 text-xs text-red-700">
            <WifiOff className="size-3" aria-hidden /> No internet: the KOT prints here and syncs later
            {target ? ` · more dishes for order #${target.orderNo}` : ""}
          </p>
        </div>
      </div>

      {!dest ? (
        <div className="min-h-0 flex-1 overflow-y-auto p-3 sm:p-4">
          <div className="mx-auto max-w-3xl space-y-4">
            <div className="flex flex-col gap-2 rounded-xl border bg-background p-3 sm:flex-row sm:items-end">
              <label className="min-w-0 flex-1 text-sm font-medium">
                Takeaway: guest&apos;s name (optional)
                <Input className="mt-1 h-11" value={guest} onChange={(e) => setGuest(e.target.value)} maxLength={100} placeholder="Riya" />
              </label>
              <Button size="lg" className="h-11" onClick={() => setWhere({ type: "takeaway", table: null })}>
                <ShoppingBag aria-hidden />
                Takeaway
              </Button>
            </div>
            {tables.length > 0 ? (
              <div>
                <h3 className="mb-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">Or pick a table</h3>
                <div className="grid grid-cols-[repeat(auto-fill,minmax(7rem,1fr))] gap-2">
                  {tables.map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => setWhere({ type: "dine_in", table: t })}
                      className={cn(
                        "flex min-h-16 flex-col items-start justify-center rounded-xl border px-3 py-2 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                        t.orderId ? "border-amber-300 bg-amber-50" : "bg-background hover:bg-muted",
                      )}
                    >
                      <span className="text-base font-bold">{t.name}</span>
                      <span className="text-xs text-muted-foreground">{t.orderId ? `Order #${t.orderNo}: add to it` : (t.area ?? "Free")}</span>
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <Button variant="outline" size="lg" className="h-11" onClick={() => setWhere({ type: "dine_in", table: null })}>
                <UtensilsCrossed aria-hidden />
                Eat here (no table)
              </Button>
            )}
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {menu ? (
              <MenuPicker categories={menu.categories} quantities={quantities} blocked={null} canManageMenu={false} onPick={pick} />
            ) : (
              <p className="p-6 text-center text-sm text-muted-foreground">
                This tablet has no saved menu yet. Open the orders screen once while online, then it works offline.
              </p>
            )}
          </div>
          <aside aria-label="Dishes on this KOT" className="flex max-h-[45dvh] shrink-0 flex-col border-t bg-background md:max-h-none md:w-[340px] md:border-t-0 md:border-l lg:w-[380px]">
            <ul className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
              {lines.length === 0 ? <li className="py-6 text-center text-sm text-muted-foreground">Tap dishes to add them.</li> : null}
              {lines.map((l) => (
                <li key={l.clientUuid} className="rounded-xl border p-2.5">
                  <div className="flex items-start gap-2">
                    <div className="min-w-0 flex-1">
                      <p className="leading-snug font-medium [overflow-wrap:anywhere]">{l.name}</p>
                      {l.modifierNames.length ? <p className="text-xs text-muted-foreground">+ {l.modifierNames.join(", ")}</p> : null}
                      {l.note ? <p className="text-xs font-medium text-[#b85f00]">Note: {l.note}</p> : null}
                    </div>
                    <span className="tabular text-sm font-semibold">{formatPrice(Math.round(l.pricePaise * l.quantity))}</span>
                  </div>
                  <div className="mt-2 flex items-center gap-1.5">
                    <button
                      type="button"
                      aria-label={l.quantity <= 1 ? `Remove ${l.name}` : `One less ${l.name}`}
                      onClick={() => setLines((prev) => stepLine(prev, l.clientUuid, -1))}
                      className="flex size-11 items-center justify-center rounded-xl border outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50"
                    >
                      {l.quantity <= 1 ? <Trash2 className="size-5 text-destructive" aria-hidden /> : <Minus className="size-5" aria-hidden />}
                    </button>
                    <span className="tabular w-10 text-center text-lg font-semibold">{formatQty(l.quantity)}</span>
                    <button
                      type="button"
                      aria-label={`One more ${l.name}`}
                      onClick={() => setLines((prev) => stepLine(prev, l.clientUuid, 1))}
                      className="flex size-11 items-center justify-center rounded-xl border outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50"
                    >
                      <Plus className="size-5" aria-hidden />
                    </button>
                  </div>
                </li>
              ))}
            </ul>
            <div className="shrink-0 space-y-2 border-t p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
              <div className="flex items-baseline justify-between">
                <span className="text-sm font-semibold">About</span>
                <span className="tabular text-xl font-bold">{formatPrice(total)}</span>
              </div>
              {dest.type === "takeaway" && !target ? (
                <div className="flex flex-wrap items-center gap-1.5 text-sm">
                  <span className="text-muted-foreground">Paid now?</span>
                  {(["cash", "upi"] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      aria-pressed={paid === m}
                      onClick={() => setPaid(paid === m ? null : m)}
                      className={cn(
                        "h-9 rounded-lg border px-3 font-medium outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                        paid === m ? "border-navy bg-navy text-white" : "bg-background hover:bg-muted",
                      )}
                    >
                      {m === "cash" ? "Cash" : "UPI (check later)"}
                    </button>
                  ))}
                </div>
              ) : null}
              <Button size="lg" variant="brand" className="h-12 w-full text-base" disabled={lines.length === 0 || sending || !menu} onClick={send}>
                <ChefHat aria-hidden />
                Send KOT and print
              </Button>
              {!target ? (
                <Button variant="ghost" className="h-10 w-full" onClick={() => setWhere(null)}>
                  Change table / takeaway
                </Button>
              ) : null}
            </div>
          </aside>
        </div>
      )}

      <DishDialog dish={dish} groups={menu?.modifier_groups ?? []} onOpenChange={(o) => !o && setDish(null)} onAdd={addEntry} />
    </div>
  );
}
