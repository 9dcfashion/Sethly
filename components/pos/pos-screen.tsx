"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Loader2, PackagePlus, PauseCircle, RefreshCw, ReceiptText, Trash2, Zap } from "lucide-react";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { normaliseMobile } from "@/lib/gst";
import { Decimal, formatINR } from "@/lib/money";
import { checkCouponAction, listTillCouponCodesAction } from "@/lib/coupons/actions";
import { normaliseCouponCode } from "@/lib/coupons/engine";
import { couponAppliedText } from "@/lib/coupons/rules";
import { CouponEntry } from "@/components/coupons/coupon-entry";
import {
  addManualItem,
  addProduct,
  attachCustomerRecord,
  buildSaleInput,
  cartIssues,
  changeQuantity,
  computeCart,
  emptyCart,
  exceedsStock,
  hasUnsavedWork,
  patchCustomer,
  removeLine,
  restoreLine,
  setBillDiscount,
  setLineDiscount,
  setQuantity,
  setSupplyType,
  setUnitPrice,
  syncCartWithCatalog,
} from "@/lib/pos/cart";
import { applyLineScopedDiscount } from "@/lib/controls/line-approval";
import { billKotFor, payLaterPayment, withBillKot, type PayLaterCustomer } from "@/lib/cafe/bill-kot";
import { PayLaterButton } from "@/components/cafe/pay-later-button";
import { toParkedBill } from "@/lib/pos/parked";
import { matchScannedCode, parseRecent, pushRecent, recentStorageKey } from "@/lib/pos/quick-bill";
import { buildCatalogIndex } from "@/lib/pos/search";
import type {
  CartDiscountApproval,
  CartResult,
  CartState,
  CatalogProduct,
  Discount,
  ManualItemInput,
  ParkedBill,
  PosContext,
  PosServices,
  PosSettings,
  PostedBill,
  QuickItem,
  SubmitSaleResult,
} from "@/lib/pos/types";
import { newClientUuid } from "@/lib/pos/uuid";
import { addPack, addWeighed, isWeighed, resolveRetailScan } from "@/lib/retail/cart-ops";
import { applyRetailPricing } from "@/lib/retail/pricing";
import { OfferStrip } from "@/components/retail/line-retail-info";
import { VariantGridDialog } from "@/components/retail/variant-grid-dialog";
import { WeighDialog } from "@/components/retail/weigh-dialog";
import { usePosStock } from "@/components/batches/use-pos-stock";
import { BillSheet, type BillSheetHandlers } from "./bill-sheet";
import { BillSummary } from "./bill-summary";
import { CameraScanner, type ScanOutcome } from "./camera-scanner";
import { CartLines, lineElementId, type CartLineHandlers } from "./cart-lines";
import { AddToOrder } from "@/components/both/add-to-order";
import { MarketplaceOrderButton, MarketplaceOrderStrip } from "@/components/channels/marketplace-order";
import { channelPayment, oversoldLines } from "@/lib/channels/marketplace";
import { JewelleryDialog } from "@/components/trade/jewellery-dialog";
import { SerialPickDialog } from "@/components/trade/serial-pick-dialog";
import { scanSerialAtPosAction } from "@/lib/trade/actions";
import { addSerialPiece, removeSerialPiece } from "@/lib/trade/pos";
import { hasTool } from "@/lib/trade/tools";
import { CustomerDialog } from "./customer-dialog";
import { DiscountDialog, type DiscountMode } from "./discount-dialog";
import { discountForTotal, formatRoundFigure } from "@/lib/pos/round-figure";
import { ManualItemDialog } from "./manual-item-dialog";
import { ParkedDialog } from "./parked-dialog";
import { PaymentDialog, type CustomerChoice, type PayError, type PaymentConfirmation } from "./payment-dialog";
import { setBillInProgress } from "@/lib/pos/bill-in-progress";
import { ProductSearch } from "./product-search";
import { QuickBill } from "./quick-bill";
import { QuickItemDialog } from "./quick-item-dialog";
import { QuickPaySheet } from "./quick-pay-sheet";
import { Kbd } from "./shortcut-legend";
import { SuccessDialog } from "./success-dialog";
import { isDesktopNow, readStored, useIsDesktop, useStoredValue, writeStored } from "./use-quick-bill";

type DialogName = "customer" | "discount" | "pay" | "parked" | "clear" | "manual" | null;

/** Put the customer chosen on the phone pay screen on the bill. */
function applyCustomerChoice(cart: CartState, choice: CustomerChoice | undefined): CartState {
  if (!choice) return cart;
  return choice.kind === "record" ? attachCustomerRecord(cart, choice.record) : patchCustomer(cart, { phone: choice.phone });
}

const isTypingTarget = (el: EventTarget | null) =>
  el instanceof HTMLElement && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);

/** Any Radix dialog on screen, including ones this component does not own (shortcut list, outlet switch). */
const overlayIsOpen = () => document.querySelector('[role="dialog"], [role="alertdialog"]') !== null;

/**
 * The billing screen. It gets everything through props: the catalog, the tax
 * context and a set of services (post a sale, find customers, hold bills).
 * The online POS passes Server Actions and localStorage; the offline POS can
 * pass Dexie-backed services to the very same component.
 *
 * Two layouts share all of the state and rules below: at `lg` and up the
 * keyboard-first desktop screen (search, bill lines, totals column, dialogs);
 * below it the phone "quick bill" flow (tiles, bill sheet, pay sheet).
 */
export function PosScreen({
  catalog,
  catalogVersion,
  context: ctx,
  settings,
  services,
  onRefreshCatalog,
  refreshing = false,
  toOrder = null,
  kitchen = null,
  payLater = null,
}: {
  catalog: CatalogProduct[];
  /** Changes whenever a fresh catalog arrives (stock sold since then is counted locally). */
  catalogVersion: string;
  context: PosContext;
  settings: PosSettings;
  services: PosServices;
  onRefreshCatalog?: () => void;
  refreshing?: boolean;
  /** Shop-and-café counter, online: "Add to a table" moves this bill onto a running order (components/both). */
  toOrder?: { canSettle: boolean } | null;
  /** A café counter: the bill's dishes go to the kitchen as a KOT (lib/cafe/bill-kot). */
  kitchen?: { sellsShelf: boolean } | null;
  /** A café counter: "Pay later" saves the bill unpaid, on this pay-at-the-counter customer (lib/cafe/bill-kot). */
  payLater?: PayLaterCustomer | null;
}) {
  const searchRef = useRef<HTMLInputElement>(null);
  const mobileSearchRef = useRef<HTMLInputElement>(null);
  const postingRef = useRef(false);

  // One client_uuid per bill: created with the cart, reused on every retry, replaced only after success or clear.
  const [rawCart, setRawCart] = useState<CartState>(() => emptyCart(newClientUuid()));
  const [sold, setSold] = useState<{ version: string; qty: Record<string, number> }>({ version: catalogVersion, qty: {} });
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [dialog, setDialog] = useState<DialogName>(null);
  // The discount dialog's mode: a discount (F8), or a round figure (F7) with the total tapped on the bill.
  const [discountMode, setDiscountMode] = useState<{ mode: DiscountMode; presetTotalPaise: number | null }>({ mode: "discount", presetTotalPaise: null });
  // Phone flow. Kept apart from `dialog` so the customer or discount dialog can open on top of these sheets.
  const [billOpen, setBillOpen] = useState(false);
  const [quickPayOpen, setQuickPayOpen] = useState(false);
  const [scanOpen, setScanOpen] = useState(false);
  const [quickItem, setQuickItem] = useState<QuickItem | null>(null);
  const [posting, setPosting] = useState(false);
  const [payError, setPayError] = useState<PayError | null>(null);
  const [posted, setPosted] = useState<PostedBill | null>(null);
  const [parkedCount, setParkedCount] = useState(0);
  const [manualName, setManualName] = useState("");
  // Retail: weigh a loose item (with its container), or pick a size of a style.
  const [weighing, setWeighing] = useState<CatalogProduct | null>(null);
  const [styleGrid, setStyleGrid] = useState<CatalogProduct | null>(null);
  const offersShown = useRef<{ uuid: string; names: Set<string> }>({ uuid: "", names: new Set() });
  // Wave 3: codes of the coupons running here today (a scanned coupon is applied without a typo round trip).
  const [tillCoupons, setTillCoupons] = useState<string[] | null>(null);
  // Specialist trades (components/trade): the product waiting for its serial, the gold piece dialog.
  const [serialFor, setSerialFor] = useState<CatalogProduct | null>(null);
  const [goldOpen, setGoldOpen] = useState(false);
  const serialsOn = !!settings.trade && hasTool(settings.trade.tools, "serials");

  // ── Derived state ─────────────────────────────────────────────────────────
  const index = buildCatalogIndex(catalog);
  const soldQty = sold.version === catalogVersion ? sold.qty : {};
  const soldOf = (productId: string) => soldQty[productId] ?? 0;
  const stockOf = (p: CatalogProduct) => (p.stock === null ? null : new Decimal(p.stock).minus(soldOf(p.id)).toNumber());
  // Lines always follow the latest catalog: a refresh updates prices, tax rates and stock in place.
  // Then offers, full boxes first and the clothing slab, re-worked on every change (lib/retail).
  const cart = applyRetailPricing(syncCartWithCatalog(rawCart, (id) => index.byId.get(id), soldOf, ctx.restaurantGstRate ?? null), ctx);
  const summary = computeCart(cart, ctx);
  const issues = cartIssues(cart, ctx, summary);
  const total = summary.totals.totalPaise;
  const dirty = hasUnsavedWork(cart);
  const isDesktop = useIsDesktop();
  const recentKey = recentStorageKey(settings.businessId, ctx.outletId);
  const recentRaw = useStoredValue(recentKey);
  const recentIds = parseRecent(recentRaw);
  // Only for a catalog that really came from the server: the offline shell starts empty while the saved one loads.
  const nothingToSell = catalogVersion !== "" && catalog.length === 0 && settings.quickItems.length === 0;
  // Stock extras: batch picker, "B Vesu has 2 · hand over there", prescription (components/batches).
  const posStock = usePosStock({
    cart,
    setCart: setRawCart,
    byId: index.byId,
    ctx,
    shortProductIds: cart.lines.filter((l) => l.productId && exceedsStock(l)).map((l) => l.productId as string),
  });

  const focusSearch = () => searchRef.current?.focus();
  /**
   * After a dialog closes. Desktop: back to the search box, ready for the next scan.
   * Phone: false, so focus goes back to the button that opened it (focusing the
   * search box there would pop the keyboard over the screen).
   */
  const afterDialog = () => {
    if (!isDesktopNow()) return false;
    focusSearch();
  };

  function apply(result: CartResult): boolean {
    if (!result.ok) {
      toast.error(result.error);
      return false;
    }
    setRawCart(result.cart);
    return true;
  }

  function startNewBill() {
    setRawCart(emptyCart(newClientUuid()));
    setSelectedKey(null);
    setPayError(null);
  }

  // ── Cart actions ──────────────────────────────────────────────────────────
  /** Add one of a product. Returns why it could not be added, or null. */
  function tryAddProduct(product: CatalogProduct): string | null {
    // A serial-tracked piece goes on the bill with its serial: ask for it first.
    if (serialsOn && product.track_serials) {
      setSerialFor(product);
      return null;
    }
    // A style opens its size grid; a kg/gram item asks for the weight (and the container).
    if (product.is_style) {
      setStyleGrid(product);
      return null;
    }
    if (isWeighed(product)) {
      setWeighing(product);
      return null;
    }
    const result = addProduct(cart, { ...product, stock: stockOf(product) }, ctx);
    if (!result.ok) return result.error;
    setRawCart(result.cart);
    setSelectedKey(product.id);
    requestAnimationFrame(() => document.getElementById(lineElementId(product.id))?.scrollIntoView({ block: "nearest" }));
    return null;
  }

  function addToCart(product: CatalogProduct): boolean {
    const error = tryAddProduct(product);
    if (error) toast.error(error);
    return error === null;
  }

  /** Lines added outside addProduct: select and show the product's own line. */
  function showLine(key: string) {
    setSelectedKey(key);
    requestAnimationFrame(() => document.getElementById(lineElementId(key))?.scrollIntoView({ block: "nearest" }));
  }

  /** Retail scans: a weighing-scale label or a box barcode. Null = not one of those. */
  function retailScan(code: string): { ok: boolean; message: string } | null {
    const scan = resolveRetailScan(code, catalog, ctx);
    if (scan.kind === "none") return null;
    if (scan.kind === "error") return { ok: false, message: scan.message };
    const product = { ...scan.product, stock: stockOf(scan.product) };
    const result = scan.kind === "pack" ? addPack(cart, product, scan.pack, ctx) : addWeighed(cart, product, scan.quantity, ctx);
    if (!result.ok) return { ok: false, message: result.error };
    setRawCart(result.cart);
    showLine(scan.kind === "pack" ? `${product.id}:${scan.pack.unitCode}` : product.id);
    if (scan.kind === "scale" && scan.warning) toast.warning(scan.warning);
    return { ok: true, message: `${scan.product.name} added to the bill.` };
  }

  function onScanCode(code: string): boolean {
    const outcome = retailScan(code);
    if (!outcome) return false;
    if (!outcome.ok) toast.error(outcome.message);
    return true;
  }

  function addWeighedItem(product: CatalogProduct, quantity: string, tareKg: string): string | null {
    const result = addWeighed(cart, { ...product, stock: stockOf(product) }, quantity, ctx, tareKg);
    if (!result.ok) return result.error;
    setRawCart(result.cart);
    showLine(product.id);
    return null;
  }

  /** A code read by the phone camera: same rules as a scanner (barcode, then SKU), never a guess. */
  function addScanned(code: string): ScanOutcome {
    const retail = retailScan(code);
    if (retail) return retail;
    const product = matchScannedCode(index, code);
    if (!product) return { ok: false, message: `No item has the code ${code}. Try again, or close this and search by name.` };
    const error = tryAddProduct(product);
    return error ? { ok: false, message: error } : { ok: true, message: `${product.name} added to the bill.` };
  }

  /** One piece of a serial-tracked product, by its serial. Returns an error message, or null when it was added. */
  function addSerial(product: CatalogProduct, serial: string): string | null {
    const result = addSerialPiece(cart, { ...product, stock: stockOf(product) }, serial, ctx);
    if (!result.ok) return result.error;
    setRawCart(result.cart);
    setSelectedKey(product.id);
    return null;
  }

  /** A scanned code that is no product: a serial / IMEI of a piece in stock adds that piece. */
  async function lookupSerial(code: string): Promise<boolean> {
    const r = await scanSerialAtPosAction({ code }).catch(() => null);
    if (!r || !r.ok || !r.data) return false;
    if ("error" in r.data) {
      toast.error(r.data.error);
      return true;
    }
    const product = index.byId.get(r.data.productId);
    if (!product) {
      toast.error("This piece's product is not in the catalog on this screen. Refresh the catalog.");
      return true;
    }
    const problem = addSerial(product, r.data.serial);
    if (problem) toast.error(problem);
    else toast.success(`${product.name} (${r.data.serial}) added`);
    return true;
  }

  /**
   * Wave 3: a scanned or typed code that is no product (nor a serial) may be a coupon running at
   * this outlet: apply it to the bill in one step.
   */
  async function lookupCode(code: string): Promise<boolean> {
    if (serialsOn && (await lookupSerial(code))) return true;
    const typed = normaliseCouponCode(code);
    if (!tillCoupons?.includes(typed)) return false;
    const r = await checkCouponAction({
      code: typed,
      outlet_id: ctx.outletId,
      where: "shop",
      customer_id: cart.customer?.id ?? null,
      phone: cart.customer?.phone || null,
    }).catch(() => null);
    if (!r) {
      toast.error("Could not reach the server to check the coupon. Try again.");
      return true;
    }
    if (!r.ok) {
      toast.error(r.error);
      return true;
    }
    setRawCart((current) => ({ ...current, coupon: r.data.terms }));
    toast.success(`Coupon ${r.data.terms.code} applied`);
    return true;
  }

  /** Several lines at once (a gold piece: metal, making, stones, hallmarking). */
  function addManualLines(inputs: ManualItemInput[]): string | null {
    let next = cart;
    for (const input of inputs) {
      const result = addManualItem(next, input, ctx);
      if (!result.ok) return result.error;
      next = result.cart;
    }
    setRawCart(next);
    return null;
  }

  /** An item that is not in the product list. Returns an error message, or null when it was added. */
  function addManual(input: ManualItemInput): string | null {
    const result = addManualItem(cart, input, ctx);
    if (!result.ok) return result.error;
    setRawCart(result.cart);
    setSelectedKey(input.key);
    requestAnimationFrame(() => document.getElementById(lineElementId(input.key))?.scrollIntoView({ block: "nearest" }));
    return null;
  }

  function openManual(name = "") {
    setManualName(name.trim());
    setDialog("manual");
  }

  function adjustSelected(delta: number) {
    const key = selectedKey ?? cart.lines.at(-1)?.key;
    if (!key) return;
    setSelectedKey(key);
    apply(changeQuantity(cart, key, delta, ctx));
  }

  const lineHandlers: CartLineHandlers = {
    onSelect: setSelectedKey,
    onSetQuantity: (key, quantity) => apply(setQuantity(cart, key, quantity, ctx)),
    onChangeQuantity: (key, delta) => {
      // A piece with a serial: one more means scanning its serial; one less takes the last piece off.
      const line = cart.lines.find((l) => l.key === key);
      if (line?.serials?.length && line.productId) {
        const product = index.byId.get(line.productId);
        if (delta > 0) return void (product && setSerialFor(product));
        return void setRawCart(removeSerialPiece(cart, line.productId, line.serials[line.serials.length - 1]));
      }
      void apply(changeQuantity(cart, key, delta, ctx));
    },
    onSetPrice: (key, paise) => apply(setUnitPrice(cart, key, paise, ctx)),
    onSetDiscount: (key, discount) => apply(setLineDiscount(cart, key, discount, ctx)),
    onRemove: (key) => {
      setRawCart(removeLine(cart, key));
      if (selectedKey === key) setSelectedKey(null);
    },
    onInvalid: (message) => void toast.error(message),
    focusSearch,
    stock: posStock.extras,
  };

  /** Phone: remove at once and offer Undo, instead of asking "are you sure?". */
  function removeWithUndo(key: string) {
    const position = cart.lines.findIndex((l) => l.key === key);
    if (position < 0) return;
    const line = cart.lines[position];
    const clientUuid = cart.clientUuid;
    setRawCart(removeLine(cart, key));
    if (selectedKey === key) setSelectedKey(null);
    toast(`Removed ${line.name}`, {
      duration: 6000,
      action: { label: "Undo", onClick: () => setRawCart((current) => restoreLine(current, { clientUuid, line, index: position })) },
    });
  }

  const billSheetHandlers: BillSheetHandlers = {
    onChangeQuantity: lineHandlers.onChangeQuantity,
    onSetQuantity: lineHandlers.onSetQuantity,
    onSetPrice: lineHandlers.onSetPrice,
    onSetDiscount: lineHandlers.onSetDiscount,
    onRemove: removeWithUndo,
    onInvalid: lineHandlers.onInvalid,
    stock: posStock.extras,
  };

  function applyBillDiscount(discount: Discount, approval?: CartDiscountApproval): string | null {
    // A manager's approval (PIN) lets this cart go above the cashier's limit.
    const result = setBillDiscount(approval ? { ...cart, discountApproval: approval } : cart, discount, ctx);
    if (!result.ok) return result.error;
    setRawCart(result.cart);
    return null;
  }

  // Approved from the owner's phone for some items only ("bakery items only").
  function applyLineDiscounts(lineKeys: string[], percent: number, approval: CartDiscountApproval): string | null {
    const result = applyLineScopedDiscount(cart, lineKeys, percent, approval, ctx);
    if (!result.ok) return result.error;
    setRawCart(result.cart);
    return null;
  }

  // ── Dialogs ───────────────────────────────────────────────────────────────
  function openDiscount() {
    // Without the discount permission the dialog asks for a manager's PIN.
    if (cart.lines.length === 0) return void toast.error("Add an item before giving a discount");
    setDiscountMode({ mode: "discount", presetTotalPaise: null });
    setDialog("discount");
  }

  // Round figure: the discount dialog in "total" mode, opened on a total above the cashier's limit when one was tapped.
  function openRoundFigure(presetTotalPaise: number | null = null) {
    if (cart.lines.length === 0) return void toast.error("Add an item before making it a round figure");
    setDiscountMode({ mode: "total", presetTotalPaise });
    setDialog("discount");
  }

  /** "Make it ₹1,240": the difference goes on as the bill discount, so GST is worked out again. */
  function applyRoundFigure(targetPaise: number) {
    const solved = discountForTotal(cart, ctx, targetPaise);
    if (!solved.ok) return void toast.error(solved.error);
    // Above the cashier's limit: the dialog shows why and asks a manager.
    if (applyBillDiscount(solved.discount)) return openRoundFigure(targetPaise);
    toast.success(`Total is now ${formatRoundFigure(solved.totalPaise)} (${formatINR(solved.discountPaise)} off)`);
  }

  function openPay() {
    if (postingRef.current) return;
    const desktop = isDesktopNow();
    if (issues.length > 0) {
      toast.error(issues[0].message);
      if (issues[0].code === "b2b_customer" || issues[0].code === "override_reason" || issues[0].code === "composition_inter_state") setDialog("customer");
      else if (!desktop && issues[0].lineKey) setBillOpen(true); // show the item with the problem
      return;
    }
    // A marketplace order: the whole bill is paid on the marketplace, in one tap (no pay screen).
    if (cart.channelOrder) {
      const short = oversoldLines(cart.lines);
      if (short.length > 0 && !ctx.allowNegativeStock) {
        toast.error(`Oversold: ${short.map((l) => l.name).join(", ")} is no longer in stock. Cancel the order on ${cart.channelOrder.channelName}.`);
        return;
      }
      void confirmPayment({ payments: [channelPayment(cart.channelOrder, total)], options: {}, email: "", changePaise: 0 });
      return;
    }
    // Schedule H medicine: note the prescription first, then straight on to pay (components/batches).
    if (posStock.askPrescriptionFirst(openPay)) return;
    if (desktop) {
      setDialog("pay");
    } else {
      // The bill sheet (if open) stays underneath, so Back on the pay screen returns to it.
      setQuickPayOpen(true);
    }
  }

  /** Phone pay screen → the full payment dialog, for splitting across modes. */
  function openSplit(choice: CustomerChoice | undefined) {
    const next = applyCustomerChoice(cart, choice);
    if (next !== cart) setRawCart(next);
    setQuickPayOpen(false);
    setDialog("pay");
  }

  function requestClear() {
    if (dirty) setDialog("clear");
    else if (isDesktopNow()) focusSearch();
  }

  // ── Held bills ────────────────────────────────────────────────────────────
  async function refreshParkedCount() {
    try {
      setParkedCount((await services.parkedStore.list()).length);
    } catch {
      setParkedCount(0);
    }
  }

  async function holdBill() {
    if (cart.lines.length === 0) return void toast.error("There is nothing to hold yet");
    try {
      await services.parkedStore.save(toParkedBill(cart, total));
    } catch (error) {
      return void toast.error(error instanceof Error ? error.message : "Could not hold the bill");
    }
    startNewBill();
    setBillOpen(false);
    toast.success("Bill held. Find it under Held bills.");
    void refreshParkedCount();
    if (isDesktopNow()) focusSearch();
  }

  async function resumeBill(bill: ParkedBill) {
    setRawCart({ ...emptyCart(bill.cart.clientUuid), ...bill.cart });
    setSelectedKey(null);
    setPayError(null);
    setDialog(null);
    try {
      await services.parkedStore.remove(bill.id);
    } catch {
      toast.error("The bill is back on screen, but it could not be removed from Held bills");
    }
    void refreshParkedCount();
  }

  // ── Posting ───────────────────────────────────────────────────────────────
  async function confirmPayment(confirmation: PaymentConfirmation) {
    // The ref (not state) is the guard: a double click or key repeat arrives before React re-renders.
    if (postingRef.current) return;
    // "Charge to room" (lib/folio): the bill is the hotel guest's, linked to the stay by meta.folio_id.
    const withCustomer = confirmation.folio
      ? { ...attachCustomerRecord(cart, confirmation.folio.customer), supplyType: "b2c" as const, meta: { ...(cart.meta ?? {}), folio_id: confirmation.folio.folioId } }
      : applyCustomerChoice(cart, confirmation.customer);
    const billCart = confirmation.email ? patchCustomer(withCustomer, { email: confirmation.email }) : withCustomer;
    const built = buildSaleInput(billCart, ctx, confirmation.payments, confirmation.options);
    if (!built.ok) {
      // A marketplace order is paid without the pay dialog: say what is wrong right here.
      if (billCart.channelOrder) toast.error(built.error);
      return setPayError({ code: "invalid", message: built.error });
    }

    postingRef.current = true;
    setPosting(true);
    setPayError(null);
    // A room charge that fails leaves the bill as it was, so it can still be paid another way.
    if (billCart !== cart && !confirmation.folio) setRawCart(billCart);

    // A café counter: the dishes on this bill go to the kitchen (meta.kot; the server makes the KOT).
    const kot = kitchen ? billKotFor(billCart.lines, catalog, kitchen) : null;
    let result: SubmitSaleResult;
    try {
      result = await services.submitSale(withBillKot(built.input, kot));
    } catch {
      result = { ok: false, code: "network", message: "Could not reach the server. Check your connection and try again." };
    }
    postingRef.current = false;
    setPosting(false);

    if (!result.ok) {
      // The cart and its client_uuid stay exactly as they are, so "Try again" can never make a second bill.
      setPayError({ code: result.code, message: result.message });
      if (billCart.channelOrder) toast.error(result.message);
      return;
    }

    const qty = { ...soldQty };
    for (const line of billCart.lines) {
      // A box of 12 takes 12 of the product's own unit.
      if (line.trackInventory && line.productId) qty[line.productId] = new Decimal(qty[line.productId] ?? 0).plus(new Decimal(line.quantity).times(line.unitFactor ?? 1)).toNumber();
    }
    setSold({ version: catalogVersion, qty });
    setPosted({
      invoiceId: result.invoiceId,
      invoiceNumber: result.invoiceNumber,
      publicToken: result.publicToken,
      totalPaise: built.summary.totals.totalPaise,
      documentType: built.summary.documentType,
      duplicate: result.duplicate,
      queued: !!result.queued,
      warnings: result.warnings,
      emailQueued: !!built.input.notify?.email && !result.duplicate,
      whatsappQueued: !!built.input.notify?.whatsapp && !result.duplicate,
      customerEmail: billCart.customer?.email ?? "",
      customerPhone: normaliseMobile(billCart.customer?.phone) ?? "",
      changePaise: confirmation.changePaise,
      ...(kot ? { kot } : {}),
    });
    setDialog(null);
    setQuickPayOpen(false);
    setBillOpen(false);
    startNewBill();
    // "Recent" tiles on the phone screen: what this device billed last comes first.
    writeStored(recentKey, JSON.stringify(pushRecent(parseRecent(readStored(recentKey)), billCart.lines.map((l) => l.productId).reverse())));
  }

  // Wave 3: the coupon codes running at this outlet today, for scans (online only; none offline).
  useEffect(() => {
    let live = true;
    listTillCouponCodesAction({ outlet_id: ctx.outletId, where: "shop" })
      .then((r) => {
        if (live && r.ok) setTillCoupons(r.data);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [ctx.outletId]);

  // ── Keyboard shortcuts ────────────────────────────────────────────────────
  const onShortcut = useEffectEvent((e: KeyboardEvent) => {
    const fKey = e.key === "F2" || e.key === "F4" || e.key === "F6" || e.key === "F7" || e.key === "F8" || e.key === "F9";
    if (fKey) {
      // Always stop the browser's own F-key actions on this screen.
      e.preventDefault();
      if (e.repeat || overlayIsOpen()) return;
      if (e.key === "F2") {
        const input = isDesktopNow() ? searchRef.current : mobileSearchRef.current;
        input?.focus();
        input?.select();
      } else if (e.key === "F4") setDialog("customer");
      else if (e.key === "F6") openManual();
      else if (e.key === "F7") openRoundFigure();
      else if (e.key === "F8") openDiscount();
      else openPay();
      return;
    }
    if (e.key === "Escape") {
      // Open dialogs, the search box and cart fields handle their own Esc first.
      if (e.defaultPrevented || overlayIsOpen()) return;
      if (isTypingTarget(e.target) && e.target !== searchRef.current && e.target !== mobileSearchRef.current) return;
      e.preventDefault();
      requestClear();
    }
  });

  useEffect(() => {
    const listener = (e: KeyboardEvent) => onShortcut(e);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  // The outlet picker in the top bar asks before clearing a bill in progress, and only then.
  useEffect(() => {
    setBillInProgress(dirty);
    return () => setBillInProgress(false);
  }, [dirty]);

  // Warn before a reload or tab close throws away a bill in progress.
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  // Tell the cashier when an offer switches on or off as the cart changes (e.g. "Sugar for ₹1" after an item comes out).
  const offerNames = [...new Set((cart.offerApplications ?? []).map((a) => a.name))].sort();
  const offerKey = `${cart.clientUuid}|${offerNames.join("|")}`;
  useEffect(() => {
    const [uuid, ...names] = offerKey.split("|");
    const now = new Set(names.filter(Boolean));
    const before = offersShown.current;
    if (before.uuid === uuid) {
      for (const name of now) if (!before.names.has(name)) toast.success(`Offer on: ${name}`);
      for (const name of before.names) if (!now.has(name)) toast(`Offer off: ${name}`, { description: "The bill no longer qualifies." });
    }
    offersShown.current = { uuid, names: now };
  }, [offerKey]);

  const parkedStore = services.parkedStore;
  useEffect(() => {
    let cancelled = false;
    parkedStore.list().then(
      (bills) => !cancelled && setParkedCount(bills.length),
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [parkedStore]);

  const closeDialog = (name: Exclude<DialogName, null>) => (open: boolean) => setDialog(open ? name : null);

  const addToOrder = (className: string) =>
    toOrder ? (
      <AddToOrder
        cart={cart}
        outletId={ctx.outletId}
        canSettle={toOrder.canSettle}
        className={className}
        onMoved={() => {
          startNewBill();
          setBillOpen(false);
        }}
      />
    ) : null;

  // Café counter (D20): the bill saved unpaid, the guest pays at pickup.
  function payLaterNow() {
    if (postingRef.current || !payLater || cart.lines.length === 0) return;
    if (issues.length > 0) return void toast.error(issues[0].message);
    void confirmPayment({ ...payLaterPayment(total, cart.customer?.id, payLater), options: {}, email: "", changePaise: 0 });
  }
  const payLaterAction = (className: string) =>
    payLater && !cart.channelOrder ? (
      <PayLaterButton className={className} onClick={payLaterNow} disabled={cart.lines.length === 0 || posting} onAccount={!!cart.customer?.id} />
    ) : null;

  const payButton = (className: string) => (
    <Button
      type="button"
      size="lg"
      className={className}
      disabled={cart.lines.length === 0 || posting}
      onClick={openPay}
      aria-keyshortcuts="F9"
    >
      <span>{cart.channelOrder ? `Paid on ${cart.channelOrder.channelName}` : "Pay"}</span>
      <span className="tabular">{formatINR(total)}</span>
      <Kbd>F9</Kbd>
    </Button>
  );

  // Wave 3: coupon code box (or the coupon applied) under the bill discount.
  const couponSlot =
    cart.lines.length > 0 ? (
      <CouponEntry
        outletId={ctx.outletId}
        where="shop"
        applied={cart.coupon ? { code: cart.coupon.code, paise: summary.couponPaise ?? 0, problem: summary.couponProblem ?? null } : null}
        onApplied={(checked) => {
          setRawCart((current) => ({ ...current, coupon: checked.terms }));
          const next = computeCart({ ...cart, coupon: checked.terms }, ctx);
          if ((next.couponPaise ?? 0) > 0) toast.success(couponAppliedText(checked.terms.code, next.couponPaise ?? 0));
        }}
        onRemove={() => setRawCart((current) => ({ ...current, coupon: null }))}
        customer={{ id: cart.customer?.id ?? null, phone: cart.customer?.phone || null }}
        className="mt-1"
      />
    ) : null;

  const billSummary = (
    <BillSummary
      couponSlot={couponSlot}
      cart={cart}
      summary={summary}
      ctx={ctx}
      issues={issues}
      onOpenCustomer={() => setDialog("customer")}
      onSupplyType={(value) => setRawCart(setSupplyType(cart, value))}
      onOpenDiscount={openDiscount}
      onRoundFigure={applyRoundFigure}
      onOpenRoundFigure={() => openRoundFigure()}
    />
  );

  return (
    <div className="flex h-full flex-col lg:flex-row">
      {/* Desktop (lg and up), left: search + bill lines. Fixed header and footer; only the lines scroll. */}
      <section aria-label="Bill" className="hidden min-h-0 min-w-0 flex-1 flex-col lg:flex">
        <div className="shrink-0 border-b bg-background p-2 sm:p-3">
          <ProductSearch
            index={index}
            inputRef={searchRef}
            stockOf={stockOf}
            onAdd={addToCart}
            onMoveToCart={() => {
              const key = selectedKey ?? cart.lines[0]?.key;
              if (key) document.getElementById(lineElementId(key))?.focus();
            }}
            onAdjustSelected={adjustSelected}
            onAddManual={openManual}
            onScanCode={onScanCode}
            onUnknownCode={serialsOn || (tillCoupons?.length ?? 0) > 0 ? lookupCode : undefined}
          />
          <OfferStrip cart={cart} className="mt-2" />
          <MarketplaceOrderStrip
            cart={cart}
            outletId={ctx.outletId}
            sellerStateCode={ctx.sellerStateCode}
            onCart={setRawCart}
            onCancelled={startNewBill}
            className="mt-2"
          />
          {settings.trade && hasTool(settings.trade.tools, "jewellery") ? (
            <div className="mt-2 flex items-center gap-1.5">
              <Button type="button" variant="outline" size="sm" onClick={() => setGoldOpen(true)}>
                Gold piece (by weight)
              </Button>
            </div>
          ) : null}
          {settings.quickItems.length > 0 ? (
            <div className="mt-2 flex items-center gap-1.5 overflow-x-auto" role="group" aria-label="Quick items">
              <span className="flex shrink-0 items-center gap-1 text-xs font-medium text-muted-foreground">
                <Zap className="size-3.5" aria-hidden /> Quick
              </span>
              {settings.quickItems.map((item) => (
                <Button key={item.id} type="button" variant="outline" size="sm" className="shrink-0" onClick={() => setQuickItem(item)}>
                  {item.name}
                </Button>
              ))}
            </div>
          ) : null}
        </div>

        <CartLines
          cart={cart}
          ctx={ctx}
          selectedKey={selectedKey}
          handlers={lineHandlers}
          nothingToSell={nothingToSell}
        />

        <div className="flex h-12 shrink-0 items-center gap-2 overflow-x-auto border-t bg-background px-2 sm:px-3">
          <Button type="button" variant="outline" onClick={() => openManual()} aria-keyshortcuts="F6" title="Bill something that is not in your product list">
            <PackagePlus aria-hidden /> Not in list <Kbd>F6</Kbd>
          </Button>
          <Button type="button" variant="outline" onClick={() => void holdBill()} disabled={cart.lines.length === 0}>
            <PauseCircle aria-hidden /> Hold
          </Button>
          <Button type="button" variant="outline" onClick={() => setDialog("parked")}>
            <ReceiptText aria-hidden /> Held bills
            <span className="tabular inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-muted px-1.5 text-xs">{parkedCount}</span>
          </Button>
          {addToOrder("")}
          {payLaterAction("")}
          <MarketplaceOrderButton marketplaces={settings.marketplaces ?? []} cart={cart} sellerStateCode={ctx.sellerStateCode} onCart={setRawCart} />
          <Button type="button" variant="ghost" onClick={requestClear} disabled={!dirty}>
            <Trash2 aria-hidden /> Clear <Kbd>Esc</Kbd>
          </Button>
          {onRefreshCatalog ? (
            <Button
              type="button"
              variant="ghost"
              className="ml-auto"
              onClick={onRefreshCatalog}
              disabled={refreshing}
              title="Load the latest prices and stock"
            >
              {refreshing ? <Loader2 className="animate-spin" aria-hidden /> : <RefreshCw aria-hidden />}
              <span className="hidden sm:inline">Refresh catalog</span>
              <span className="sr-only sm:hidden">Refresh catalog</span>
            </Button>
          ) : null}
        </div>
      </section>

      {/* Desktop, right: customer, totals and Pay. A fixed-width column. */}
      <aside aria-label="Customer and totals" className="hidden w-88 shrink-0 flex-col gap-3 border-l bg-muted/30 p-3 lg:flex">
        {billSummary}
        {payButton("h-14 shrink-0 justify-between gap-3 px-4 text-lg")}
      </aside>

      {/* Phones and small tablets: tap tiles to add, sticky bill bar with Pay. */}
      <QuickBill
        index={index}
        // Sizes of a style are picked from the style's grid, not shown as tiles.
        catalog={catalog.filter((p) => !p.search_hidden)}
        cart={cart}
        summary={summary}
        issues={issues}
        ctx={ctx}
        settings={settings}
        recentIds={recentIds}
        nothingToSell={nothingToSell}
        stockOf={stockOf}
        searchRef={mobileSearchRef}
        parkedCount={parkedCount}
        posting={posting}
        refreshing={refreshing}
        onRefreshCatalog={onRefreshCatalog}
        onAddProduct={addToCart}
        onScanCode={onScanCode}
        onOpenManual={openManual}
        onOpenQuickItem={setQuickItem}
        onOpenScanner={() => setScanOpen(true)}
        onOpenBill={() => setBillOpen(true)}
        onOpenParked={() => setDialog("parked")}
        onPay={openPay}
      />

      <BillSheet
        couponSlot={couponSlot}
        open={billOpen}
        onOpenChange={setBillOpen}
        cart={cart}
        summary={summary}
        ctx={ctx}
        issues={issues}
        handlers={billSheetHandlers}
        parkedCount={parkedCount}
        dirty={dirty}
        posting={posting}
        onOpenCustomer={() => setDialog("customer")}
        onOpenDiscount={openDiscount}
        onRoundFigure={applyRoundFigure}
        onOpenRoundFigure={() => openRoundFigure()}
        onHold={() => void holdBill()}
        onOpenParked={() => setDialog("parked")}
        onClear={requestClear}
        onPay={openPay}
        extraAction={
          <>
            {addToOrder("h-11 flex-1 text-base")}
            {payLaterAction("h-11 flex-1 text-base")}
            <MarketplaceOrderButton
              marketplaces={settings.marketplaces ?? []}
              cart={cart}
              sellerStateCode={ctx.sellerStateCode}
              onCart={setRawCart}
              className="h-11 flex-1 text-base"
            />
            <MarketplaceOrderStrip
              cart={cart}
              outletId={ctx.outletId}
              sellerStateCode={ctx.sellerStateCode}
              onCart={setRawCart}
              onCancelled={() => {
                startNewBill();
                setBillOpen(false);
              }}
              className="basis-full"
            />
          </>
        }
      />
      <QuickPaySheet
        open={quickPayOpen}
        onOpenChange={setQuickPayOpen}
        cart={cart}
        summary={summary}
        settings={settings}
        services={services}
        posting={posting}
        error={payError}
        onConfirm={(confirmation) => void confirmPayment(confirmation)}
        onSplit={openSplit}
        onOpenCustomer={() => setDialog("customer")}
        onRefreshCatalog={
          onRefreshCatalog
            ? () => {
                setQuickPayOpen(false);
                setPayError(null);
                onRefreshCatalog();
              }
            : undefined
        }
      />
      <CameraScanner open={scanOpen} onOpenChange={setScanOpen} onDetected={addScanned} />
      {posStock.dialogs}
      <WeighDialog
        product={weighing}
        variant={isDesktop ? "dialog" : "sheet"}
        onOpenChange={(open) => !open && setWeighing(null)}
        onClosed={afterDialog}
        onAdd={addWeighedItem}
      />
      <VariantGridDialog
        style={styleGrid}
        catalog={catalog}
        variant={isDesktop ? "dialog" : "sheet"}
        stockOf={stockOf}
        onPick={addToCart}
        onOpenChange={(open) => !open && setStyleGrid(null)}
        onClosed={afterDialog}
      />
      <QuickItemDialog
        item={quickItem}
        variant={isDesktop ? "dialog" : "sheet"}
        onOpenChange={(open) => !open && setQuickItem(null)}
        onClosed={afterDialog}
        ctx={ctx}
        businessId={settings.businessId}
        onAdd={addManual}
      />

      <CustomerDialog
        open={dialog === "customer"}
        onOpenChange={closeDialog("customer")}
        cart={cart}
        summary={summary}
        settings={settings}
        services={services}
        onCart={setRawCart}
        onClosed={afterDialog}
      />
      <DiscountDialog
        open={dialog === "discount"}
        onOpenChange={closeDialog("discount")}
        mode={discountMode.mode}
        presetTotalPaise={discountMode.presetTotalPaise}
        cart={cart}
        summary={summary}
        ctx={ctx}
        onApply={applyBillDiscount}
        onApplyLines={applyLineDiscounts}
        onClosed={afterDialog}
      />
      <PaymentDialog
        open={dialog === "pay"}
        onOpenChange={closeDialog("pay")}
        cart={cart}
        summary={summary}
        settings={settings}
        posting={posting}
        error={payError}
        outletId={ctx.outletId}
        onConfirm={(confirmation) => void confirmPayment(confirmation)}
        onRefreshCatalog={
          onRefreshCatalog
            ? () => {
                setDialog(null);
                setPayError(null);
                onRefreshCatalog();
              }
            : undefined
        }
        onClosed={afterDialog}
      />
      <SerialPickDialog
        product={serialFor}
        outletId={ctx.outletId}
        onSerial={addSerial}
        onOpenChange={(open) => !open && setSerialFor(null)}
        onClosed={afterDialog}
        taken={cart.lines.flatMap((l) => l.serials ?? [])}
      />
      {settings.trade ? (
        <JewelleryDialog open={goldOpen} onOpenChange={setGoldOpen} trade={settings.trade} onAdd={addManualLines} onClosed={afterDialog} />
      ) : null}
      <ManualItemDialog
        open={dialog === "manual"}
        initialName={manualName}
        onOpenChange={closeDialog("manual")}
        ctx={ctx}
        settings={settings}
        onAdd={addManual}
        onClosed={afterDialog}
      />
      <ParkedDialog
        open={dialog === "parked"}
        onOpenChange={closeDialog("parked")}
        store={services.parkedStore}
        currentBillInUse={dirty}
        onResume={(bill) => void resumeBill(bill)}
        onChanged={() => void refreshParkedCount()}
        onClosed={afterDialog}
      />
      <SuccessDialog
        bill={posted}
        variant={isDesktop ? "dialog" : "screen"}
        settings={settings}
        sendEmailReceipt={services.sendEmailReceipt}
        printQueuedBill={services.printQueuedBill}
        onNewBill={() => setPosted(null)}
        onClosed={afterDialog}
      />

      <AlertDialog open={dialog === "clear"} onOpenChange={closeDialog("clear")}>
        <AlertDialogContent
          onCloseAutoFocus={(e) => {
            if (afterDialog() !== false) e.preventDefault();
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>Clear this bill?</AlertDialogTitle>
            <AlertDialogDescription>
              All items and the customer will be removed. Use Hold instead if the customer is coming back.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep the bill</AlertDialogCancel>
            <Button
              variant="destructive"
              onClick={() => {
                startNewBill();
                setDialog(null);
                setBillOpen(false);
              }}
            >
              Clear bill
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
