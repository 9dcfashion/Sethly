"use client";

import { useRef } from "react";
import { Minus, Plus, X } from "lucide-react";
import { toast } from "sonner";
import { ProductSearch } from "@/components/pos/product-search";
import { Button } from "@/components/ui/button";
import { formatINR, formatQty } from "@/lib/money";
import { addProduct, changeQuantity, lineDiscountPaise, lineGrossPaise, removeLine } from "@/lib/pos/cart";
import { applyRetailPricing } from "@/lib/retail/pricing";
import { RetailLineInfo } from "@/components/retail/line-retail-info";
import type { CatalogIndex } from "@/lib/pos/search";
import type { CartState, PosContext } from "@/lib/pos/types";

/**
 * Step 3: what the customer takes instead. Scan or search exactly like the POS;
 * the same cart rules apply (stock, price, tax). Leave it empty for a plain return.
 */
export function NewItems({
  index,
  cart,
  ctx,
  onChange,
}: {
  index: CatalogIndex;
  cart: CartState;
  ctx: PosContext;
  onChange: (cart: CartState) => void;
}) {
  const searchRef = useRef<HTMLInputElement | null>(null);

  function apply(result: { ok: true; cart: CartState } | { ok: false; error: string }): boolean {
    if (!result.ok) {
      toast.error(result.error);
      return false;
    }
    onChange(result.cart);
    return true;
  }

  // The lines as the bill will charge them: offers and the clothing slab applied, so a
  // ₹3,299 shoe reads "GST 18%" here, as on the POS and the new bill (not the stored 5%).
  const priced = new Map(applyRetailPricing(cart, ctx).lines.map((l) => [l.key, l]));

  return (
    <div className="grid gap-2">
      <ProductSearch
        index={index}
        inputRef={searchRef}
        stockOf={(p) => p.stock}
        onAdd={(product) => apply(addProduct(cart, product, ctx))}
        onMoveToCart={() => undefined}
        onAdjustSelected={() => undefined}
        onAddManual={(name) => toast.error(name.trim() ? `"${name.trim()}" is not in your product list` : "Search for an item in your product list")}
      />
      {cart.lines.length === 0 ? (
        <p className="rounded-xl border border-dashed p-3 text-center text-sm text-muted-foreground">
          Nothing new. Scan the item the customer takes instead, or leave this empty for a plain return.
        </p>
      ) : (
        <ul className="grid gap-1.5">
          {cart.lines.map((line) => {
            const charged = priced.get(line.key) ?? line;
            return (
              <li key={line.key} className="flex items-center gap-2 rounded-xl border bg-card px-3 py-2">
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{line.name}</span>
                  <span className="tabular block text-xs text-muted-foreground">
                    {formatINR(line.unitPricePaise)} each{charged.gstRate ? ` · GST ${charged.gstRate}%` : ""}
                  </span>
                  <RetailLineInfo line={charged} canDiscount={false} onSetDiscount={() => false} />
                </span>
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    type="button"
                    variant="outline"
                    size="icon-xs"
                    aria-label={`One less ${line.name}`}
                    onClick={() => (Number(line.quantity) <= 1 ? onChange(removeLine(cart, line.key)) : apply(changeQuantity(cart, line.key, -1, ctx)))}
                  >
                    <Minus aria-hidden />
                  </Button>
                  <span className="tabular w-8 text-center text-sm font-semibold">{formatQty(line.quantity)}</span>
                  <Button type="button" variant="outline" size="icon-xs" aria-label={`One more ${line.name}`} onClick={() => apply(changeQuantity(cart, line.key, 1, ctx))}>
                    <Plus aria-hidden />
                  </Button>
                </div>
                <span className="tabular w-24 shrink-0 text-right font-semibold">{formatINR(lineGrossPaise(charged) - lineDiscountPaise(charged))}</span>
                <Button type="button" variant="ghost" size="icon-xs" aria-label={`Remove ${line.name}`} onClick={() => onChange(removeLine(cart, line.key))}>
                  <X aria-hidden />
                </Button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
