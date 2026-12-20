"use client";

import { useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { CameraScanner, type ScanOutcome } from "@/components/pos/camera-scanner";
import { addShelfItemsAction, removeShelfItemAction, updateShelfItemAction } from "@/lib/both/actions";
import {
  isWeighed,
  quantityWithUnit,
  scannedShelfProduct,
  searchShelf,
  shelfLineFor,
  shelfLines,
  shelfStockProblem,
} from "@/lib/both/shelf";
import { Decimal } from "@/lib/money";
import type { ErrorContext } from "@/lib/orders/errors";
import { buildCatalogIndex } from "@/lib/pos/search";
import type { CatalogProduct } from "@/lib/pos/types";
import { newClientUuid } from "@/lib/pos/uuid";
import { itemDisplayName } from "@/lib/restaurant/labels";
import type { OrderItemRow } from "@/lib/restaurant/types";
import { callAction } from "@/components/orders/use-order-action";
import { ShelfLines } from "./shelf-lines";
import { ShelfResults } from "./shelf-results";
import { WeightDialog, type WeightTarget } from "./weight-dialog";

/** A quantity being changed: shown at once, until the refreshed line arrives. */
interface Draft {
  qty: number;
  seen: string | null;
  pending: boolean;
}

/** Units sold by weight or volume when the product is no longer in the shelf list. */
const DECIMAL_UNITS = new Set(["KGS", "GMS", "LTR", "MLT"]);
/** A line just added (not yet in the refreshed order) takes the next tap of the same product for this long. */
const RECENT_LINE_MS = 20_000;

const add3 = (a: number | string, b: number | string) => new Decimal(a).plus(b).toNumber();

/** What the shelf part of the order screen needs from the screen. */
export interface UseShelfOptions {
  orderId: string;
  catalog: CatalogProduct[];
  allowNegativeStock: boolean;
  /** The order's items as the screen has them now. */
  items: OrderItemRow[];
  /** The latest items, read when queued work runs. */
  getItems: () => OrderItemRow[];
  /** The bill new goods go on (not 1 once bill 1 is paid). Bill 1 when not given. */
  openBill?: () => number;
  /** The screen's save queue: shelf changes are saved in order with the dishes. */
  enqueue: (work: () => Promise<void>) => Promise<void>;
  /** Shows why nothing can be added right now (offline, check printed …); true when refused. */
  refuse: () => boolean;
  report: (error: string, context?: ErrorContext) => void;
  /**
   * Café (wave 2): on a dine-in order each shelf line has a "Served at the table / Take away"
   * switch (restaurant service at the table price, or goods at the shelf price). Null: no switch.
   */
  onServed?: ((item: OrderItemRow, served: boolean) => void) | null;
}

/**
 * Shelf goods on a café order ("Both" counter): search and scan add packed
 * goods to the same order as the food, handed over at once and never sent to
 * the kitchen, so the guest pays once. Returns the parts the order screen
 * places: the picker hooks, the panel section and the dialogs.
 */
export function useShelf(opts: UseShelfOptions) {
  const { orderId, catalog, allowNegativeStock, refuse, report, enqueue, getItems, openBill } = opts;
  const index = useMemo(() => buildCatalogIndex(catalog), [catalog]);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [hidden, setHidden] = useState<Record<string, true>>({});
  const [adding, setAdding] = useState<Array<{ key: string; label: string; productId: string; quantity: number }>>([]);
  const [weight, setWeight] = useState<(WeightTarget & { product: CatalogProduct | null; item: OrderItemRow | null }) | null>(null);
  const [scanOpen, setScanOpen] = useState(false);
  const draftsRef = useRef<Record<string, Draft>>({});
  const hiddenRef = useRef(new Set<string>());
  const recent = useRef(new Map<string, { id: string; quantity: number; at: number }>());

  function setDraft(id: string, draft: Draft | null) {
    const next = { ...draftsRef.current };
    if (draft) next[id] = draft;
    else delete next[id];
    draftsRef.current = next;
    setDrafts(next);
  }

  const quantityOf = (item: OrderItemRow): number => {
    const d = drafts[item.id];
    return d && (d.pending || d.seen === item.updated_at) ? d.qty : item.quantity;
  };
  const latestQuantity = (item: Pick<OrderItemRow, "id" | "quantity" | "updated_at">): number => {
    const d = draftsRef.current[item.id];
    return d && (d.pending || d.seen === item.updated_at) ? d.qty : item.quantity;
  };

  const lines = shelfLines(opts.items).filter((i) => !hidden[i.id]);
  const quantities = new Map<string, number>();
  for (const line of lines) if (line.product_id) quantities.set(line.product_id, add3(quantities.get(line.product_id) ?? 0, quantityOf(line)));
  for (const a of adding) quantities.set(a.productId, add3(quantities.get(a.productId) ?? 0, a.quantity));

  const productOf = (id: string | null) => (id ? (index.byId.get(id) ?? null) : null);
  const decimalOf = (item: OrderItemRow) => productOf(item.product_id)?.allow_decimal ?? DECIMAL_UNITS.has(item.unit_code);

  /** Where the next tap of this product goes: its shelf line, or one just added. */
  function lineFor(productId: string, items: OrderItemRow[]): { id: string; quantity: number; seen: string | null } | null {
    const r = recent.current.get(productId);
    const fresh = r && Date.now() - r.at < RECENT_LINE_MS && !hiddenRef.current.has(r.id) ? r.id : null;
    // A line served at the table grows only while it is the one just added (D01).
    const line = shelfLineFor(items, productId, fresh);
    if (line) return { id: line.id, quantity: latestQuantity(line), seen: line.updated_at };
    if (r && fresh && !items.some((i) => i.id === r.id)) {
      const d = draftsRef.current[r.id];
      return { id: r.id, quantity: d ? d.qty : r.quantity, seen: null };
    }
    return null;
  }

  /** How much of this product the order would hold with `more` added. */
  function wanted(productId: string, items: OrderItemRow[], more: number): number {
    let total = more;
    for (const line of shelfLines(items)) {
      if (line.product_id === productId && !hiddenRef.current.has(line.id)) total = add3(total, latestQuantity(line));
    }
    const r = recent.current.get(productId);
    if (r && !items.some((i) => i.id === r.id) && !hiddenRef.current.has(r.id)) total = add3(total, draftsRef.current[r.id]?.qty ?? r.quantity);
    return total;
  }

  async function saveQuantity(id: string, qty: number, seen: string | null) {
    setDraft(id, { qty, seen, pending: true });
    const result = await callAction(() => updateShelfItemAction({ item_id: id, quantity: String(qty) }));
    const latest = draftsRef.current[id];
    if (result.ok) {
      if (latest && latest.qty === qty) setDraft(id, { ...latest, pending: false });
      for (const r of recent.current.values()) if (r.id === id) r.quantity = qty;
    } else {
      setDraft(id, null);
      report(result.error, "item");
    }
  }

  /** Add `qty` of a product: onto its line when it has one, else a new line. Returns why not, or null. */
  function add(product: CatalogProduct, qty: number): string | null {
    if (refuse()) return "refused";
    const problem = shelfStockProblem(product, wanted(product.id, getItems(), qty), allowNegativeStock);
    if (problem) {
      toast.error(problem);
      return problem;
    }
    const key = newClientUuid();
    const label = `${isWeighed(product) ? quantityWithUnit(qty, product.unit_code) : `${qty} ×`} ${product.name}`;
    setAdding((list) => [...list, { key, label, productId: product.id, quantity: qty }]);
    void enqueue(async () => {
      try {
        // Add to a line on the bill the goods go on (a paid bill's line cannot grow).
        const bill = openBill?.() ?? 1;
        const items = getItems().filter((i) => !hiddenRef.current.has(i.id) && (bill === 1 || i.bill_no === bill));
        const line = isWeighed(product) ? null : lineFor(product.id, items);
        if (line) {
          // The line shows the new quantity from here on: the "Adding" row goes first.
          setAdding((list) => list.filter((a) => a.key !== key));
          await saveQuantity(line.id, add3(line.quantity, qty), line.seen);
          return;
        }
        const result = await callAction(() =>
          addShelfItemsAction({
            order_id: orderId,
            items: [{ product_id: product.id, quantity: String(qty), client_uuid: key, ...(bill !== 1 ? { bill_no: bill } : {}) }],
          }),
        );
        if (result.ok) {
          const id = result.data.item_ids[0];
          if (id) recent.current.set(product.id, { id, quantity: qty, at: Date.now() });
          if (result.data.reopened) toast.message("The printed check was reopened. Print it again for the guest.");
        } else {
          report(result.error);
        }
      } finally {
        setAdding((list) => list.filter((a) => a.key !== key));
      }
    });
    return null;
  }

  function pick(product: CatalogProduct) {
    if (refuse()) return;
    if (isWeighed(product)) {
      setWeight({
        product,
        item: null,
        name: product.name,
        unitCode: product.unit_code,
        allowDecimal: true,
        pricePaise: product.sale_price_paise,
        current: "",
        mode: "add",
      });
      return;
    }
    add(product, 1);
  }

  function remove(item: OrderItemRow) {
    if (refuse()) return;
    hiddenRef.current.add(item.id);
    setHidden((h) => ({ ...h, [item.id]: true }));
    setDraft(item.id, null);
    for (const [productId, r] of recent.current) if (r.id === item.id) recent.current.delete(productId);
    void enqueue(async () => {
      const result = await callAction(() => removeShelfItemAction({ item_id: item.id }));
      if (!result.ok) {
        hiddenRef.current.delete(item.id);
        setHidden((h) => {
          const next = { ...h };
          delete next[item.id];
          return next;
        });
        report(result.error, "item");
      }
    });
  }

  function step(item: OrderItemRow, delta: number) {
    if (refuse()) return;
    const next = add3(latestQuantity(item), delta);
    if (next <= 0) return remove(item);
    if (next > 9999) return;
    const product = productOf(item.product_id);
    if (delta > 0 && product) {
      const problem = shelfStockProblem(product, wanted(product.id, getItems(), delta), allowNegativeStock);
      if (problem) return void toast.error(problem);
    }
    setDraft(item.id, { qty: next, seen: item.updated_at, pending: true });
    void enqueue(() => saveQuantity(item.id, next, item.updated_at));
  }

  function edit(item: OrderItemRow) {
    if (refuse()) return;
    setWeight({
      product: productOf(item.product_id),
      item,
      name: itemDisplayName(item),
      unitCode: item.unit_code,
      allowDecimal: decimalOf(item),
      pricePaise: item.unit_price_paise,
      current: String(latestQuantity(item)),
      mode: "change",
    });
  }

  function saveWeight(quantity: string): string | null {
    const target = weight;
    if (!target) return null;
    const qty = Number(quantity);
    if (target.item) {
      const item = target.item;
      const delta = new Decimal(qty).minus(latestQuantity(item)).toNumber();
      if (delta > 0 && target.product) {
        const problem = shelfStockProblem(target.product, wanted(target.product.id, getItems(), delta), allowNegativeStock);
        if (problem) return problem;
      }
      setWeight(null);
      setDraft(item.id, { qty, seen: item.updated_at, pending: true });
      void enqueue(() => saveQuantity(item.id, qty, item.updated_at));
      return null;
    }
    if (!target.product) return null;
    const problem = add(target.product, qty);
    if (problem && problem !== "refused") return problem;
    setWeight(null);
    return null;
  }

  /** Enter in the search box: a scanned barcode or SKU adds that item. True when it did. */
  function onEnter(query: string): boolean {
    const product = scannedShelfProduct(index, query);
    if (!product) return false;
    pick(product);
    return true;
  }

  function onScanned(code: string): ScanOutcome {
    const product = scannedShelfProduct(index, code);
    if (!product) return { ok: false, message: `No shelf item has the code ${code}. Try again, or close this and search by name.` };
    if (isWeighed(product)) {
      setScanOpen(false);
      pick(product);
      return { ok: true, message: `${product.name}: type the weight.` };
    }
    const problem = add(product, 1);
    return problem ? { ok: false, message: problem === "refused" ? "Nothing can be added to this order now." : problem } : { ok: true, message: `${product.name} added to the bill.` };
  }

  /** The menu picker's shelf hooks; `blocked`: why nothing can be added now (cards shown dimmed). */
  const pickerFor = (blocked: string | null) => ({
    count: (query: string) => searchShelf(index, query).length,
    results: (query: string) => <ShelfResults products={searchShelf(index, query)} quantities={quantities} blocked={!!blocked} onPick={pick} />,
    onEnter,
    onScan: () => {
      if (!refuse()) setScanOpen(true);
    },
  });

  /** The order panel's shelf section; `editable`: lines can be changed now. */
  const renderSection = (editable: boolean) => (
    <ShelfLines
      items={lines}
      adding={adding.map((a) => ({ key: a.key, label: a.label }))}
      quantityOf={quantityOf}
      mrpOf={(id) => productOf(id)?.mrp_paise ?? null}
      decimalOf={decimalOf}
      editable={editable}
      handlers={{ onStep: step, onEdit: edit, onRemove: remove, onServed: opts.onServed ?? undefined }}
    />
  );

  const dialogs = (
    <>
      <WeightDialog target={weight} onOpenChange={(open) => !open && setWeight(null)} onSave={saveWeight} />
      <CameraScanner open={scanOpen} onOpenChange={setScanOpen} onDetected={onScanned} />
    </>
  );

  return {
    pickerFor,
    renderSection,
    dialogs,
    /** Shelf lines (and adds on the way), for the empty state and the item count. */
    lineCount: lines.length + adding.length,
    quantity: [...quantities.values()].reduce((sum, q) => add3(sum, q), 0),
    quantityOf,
    isHidden: (id: string) => !!hidden[id],
  };
}
