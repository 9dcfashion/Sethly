/**
 * The POS side of specialist trades: what the till needs to know (tools on, finance
 * companies, today's gold rates) and the cart steps for serial-tracked pieces.
 * Pure, like lib/pos/cart.
 */
import { addProduct } from "@/lib/pos/cart";
import type { CartResult, CartState, CatalogProduct, PosContext } from "@/lib/pos/types";
import { normaliseSerial, SERIAL_PATTERN } from "./serials";

export interface PosTrade {
  tools: string[];
  partners: Array<{ id: string; name: string; kind: "finance" | "bank" }>;
  /** Latest rate per metal and purity, e.g. gold 22K. */
  rates: Array<{ metal: string; purity: string; rate_per_g_paise: number; rate_date: string }>;
}

/** Adds one piece of a serial-tracked product with its serial (one line per product; quantity = pieces). */
export function addSerialPiece(cart: CartState, product: CatalogProduct, serialText: string, ctx: PosContext): CartResult {
  const serial = normaliseSerial(serialText);
  if (!serial || !SERIAL_PATTERN.test(serial)) return { ok: false, error: "Scan or type a serial number (letters, digits and - / . _ : only)" };
  if (cart.lines.some((l) => l.serials?.includes(serial))) return { ok: false, error: `${serial} is already on this bill` };
  const existing = cart.lines.find((l) => l.productId === product.id);
  if (existing && existing.serials === undefined && Number(existing.quantity) > 0) {
    // A line added before serials were asked for: its pieces still need theirs.
    return { ok: false, error: `Remove "${product.name}" from the bill and add it again by its serial` };
  }
  const added = addProduct(cart, product, ctx, 1);
  if (!added.ok) return added;
  return {
    ok: true,
    cart: {
      ...added.cart,
      lines: added.cart.lines.map((l) => (l.productId === product.id ? { ...l, serials: [...(l.serials ?? []), serial] } : l)),
    },
  };
}

/** Takes one piece (by its serial) off the bill. */
export function removeSerialPiece(cart: CartState, productId: string, serial: string): CartState {
  return {
    ...cart,
    lines: cart.lines.flatMap((l) => {
      if (l.productId !== productId || !l.serials?.includes(serial)) return [l];
      const serials = l.serials.filter((s) => s !== serial);
      return serials.length === 0 ? [] : [{ ...l, serials, quantity: String(serials.length) }];
    }),
  };
}

/** Today's (latest) rate of a metal and purity, in paise per gram. */
export function rateFor(trade: PosTrade | undefined, metal: string, purity: string): number | null {
  const r = trade?.rates.find((x) => x.metal === metal && x.purity === purity.toUpperCase());
  return r ? r.rate_per_g_paise : null;
}
