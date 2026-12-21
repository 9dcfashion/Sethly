"use client";

import { useRef, useState } from "react";
import { Minus, Percent, Plus, X } from "lucide-react";
import { toast } from "sonner";
import { CommitInput } from "@/components/pos/commit-input";
import { DiscountKindToggle, discountInputValue, parseDiscountInput } from "@/components/pos/cart-lines";
import { ProductSearch } from "@/components/pos/product-search";
import { Button } from "@/components/ui/button";
import { formatINR, formatQty } from "@/lib/money";
import { addProduct, changeQuantity, isDiscountSet, lineDiscountPaise, lineGrossPaise, removeLine } from "@/lib/pos/cart";
import { applyRetailPricing } from "@/lib/retail/pricing";
import { RetailLineInfo } from "@/components/retail/line-retail-info";
import type { CatalogIndex } from "@/lib/pos/search";
import type { CartLine, CartState, CatalogProduct, Discount, PosContext } from "@/lib/pos/types";

/**
 * Step 3: what the customer takes instead. Scan or search exactly like the POS;
 * the same cart rules apply (stock, price, tax, discount limit). Leave it empty
 * for a plain return.
 */
export function NewItems({
  index,
  cart,
  ctx,
  onChange,
  onAdd,
  onSetDiscount,
  onBillDiscount,
  lineExtra,
}: {
  index: CatalogIndex;
  cart: CartState;
  ctx: PosContext;
  onChange: (cart: CartState) => void;
  /** Adds a product (serial pick, another outlet's stock …); defaults to the plain cart add. */
  onAdd?: (product: CatalogProduct) => boolean;
  /** A discount on one line; returns false when it was not applied (e.g. a manager is being asked). */
  onSetDiscount?: (key: string, discount: Discount) => boolean;
  /** Opens the discount on the whole new bill. */
  onBillDiscount?: () => void;
  /** Under a line: stock at the other outlets, "hand over at B". */
  lineExtra?: (line: CartLine) => React.ReactNode;
}) {
  const searchRef = useRef<HTMLInputElement | null>(null);
  const [discountOpen, setDiscountOpen] = useState<Record<string, boolean>>({});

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
        onAdd={(product) => (onAdd ? onAdd(product) : apply(addProduct(cart, product, ctx)))}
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
            const off = lineDiscountPaise(charged);
            const showDiscount = !!onSetDiscount && (discountOpen[line.key] || isDiscountSet(line.discount));
            return (
              <li key={line.key} className="grid gap-1.5 rounded-xl border bg-card px-3 py-2">
                <div className="flex items-center gap-2">
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">{line.name}</span>
                    <span className="tabular block text-xs text-muted-foreground">
                      {formatINR(line.unitPricePaise)} each{charged.gstRate ? ` · GST ${charged.gstRate}%` : ""}
                      {line.serials?.length ? ` · S/N ${line.serials.join(", ")}` : ""}
                    </span>
                    <RetailLineInfo
                      line={charged}
                      canDiscount={!!onSetDiscount}
                      onSetDiscount={(d) => (onSetDiscount ? onSetDiscount(line.key, d) : false)}
                    />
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
                    <Button
                      type="button"
                      variant="outline"
                      size="icon-xs"
                      aria-label={`One more ${line.name}`}
                      disabled={!!line.serials?.length}
                      title={line.serials?.length ? "Scan the next piece's serial to add one more" : undefined}
                      onClick={() => apply(changeQuantity(cart, line.key, 1, ctx))}
                    >
                      <Plus aria-hidden />
                    </Button>
                  </div>
                  <span className="w-24 shrink-0 text-right">
                    <span className="tabular block font-semibold">{formatINR(lineGrossPaise(charged) - off)}</span>
                    {off > 0 ? <span className="tabular block text-xs text-muted-foreground line-through">{formatINR(lineGrossPaise(charged))}</span> : null}
                  </span>
                  <Button type="button" variant="ghost" size="icon-xs" aria-label={`Remove ${line.name}`} onClick={() => onChange(removeLine(cart, line.key))}>
                    <X aria-hidden />
                  </Button>
                </div>
                {onSetDiscount ? (
                  showDiscount ? (
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs text-muted-foreground">Discount</span>
                      <CommitInput
                        aria-label={`Discount on ${line.name} in ${line.discount.kind === "amount" ? "rupees" : "percent"}`}
                        inputMode="decimal"
                        placeholder="0"
                        autoFocus={!isDiscountSet(line.discount)}
                        value={discountInputValue(line.discount)}
                        onCommit={(v) => {
                          const parsed = parseDiscountInput(v, line.discount.kind);
                          if (!parsed) {
                            toast.error("Enter a valid discount");
                            return false;
                          }
                          return onSetDiscount(line.key, parsed);
                        }}
                        className="tabular h-8 w-20 rounded-lg border border-input bg-background px-2 text-right text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
                      />
                      <DiscountKindToggle
                        kind={line.discount.kind}
                        label={`Discount on ${line.name}`}
                        onChange={(kind) => onSetDiscount(line.key, kind === "amount" ? { kind, paise: 0 } : { kind, percent: 0 })}
                      />
                    </div>
                  ) : (
                    <Button
                      type="button"
                      variant="link"
                      size="sm"
                      className="h-auto justify-self-start px-0 text-xs"
                      onClick={() => {
                        // Opens in % (how a manager gives it: "10 % for the trouble"); the toggle still offers ₹.
                        if (line.discount.kind === "amount" && !isDiscountSet(line.discount)) onSetDiscount(line.key, { kind: "percent", percent: 0 });
                        setDiscountOpen((prev) => ({ ...prev, [line.key]: true }));
                      }}
                    >
                      <Percent aria-hidden /> Discount on this item
                    </Button>
                  )
                ) : null}
                {lineExtra?.(line)}
              </li>
            );
          })}
        </ul>
      )}
      {onBillDiscount && cart.lines.length > 1 ? (
        <Button type="button" variant="ghost" size="sm" className="justify-self-start" onClick={onBillDiscount}>
          <Percent aria-hidden /> Discount on all new items
        </Button>
      ) : null}
    </div>
  );
}
