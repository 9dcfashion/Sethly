import { Store } from "lucide-react";
import { z } from "zod";
import { ExchangeScreen } from "@/components/exchange/exchange-screen";
import { EmptyState } from "@/components/shared/empty-state";
import { requirePage } from "@/lib/auth/context";
import { parseFoundBills, parseReturnBill } from "@/lib/exchange/parse";
import type { ReturnBill } from "@/lib/exchange/types";
import { buildPosContext } from "@/lib/pos/cart";
import { loadPosCatalog } from "@/lib/pos/load";
import type { CatalogProduct } from "@/lib/pos/types";

export const metadata = { title: "Return or exchange" };

/**
 * One screen for a return or an exchange: find the bill, tick what comes back,
 * scan what goes out, one confirm. Opened from the POS top bar, a bill
 * (?bill=<id>) or the sales list.
 */
export default async function ExchangePage({ searchParams }: { searchParams: Promise<{ bill?: string | string[] }> }) {
  const ctx = await requirePage(["sales.exchange", "sales.credit_note"]);
  const outlet = ctx.outlet;
  if (!outlet) {
    return (
      <div className="p-4">
        <EmptyState icon={Store} title="No outlet" description="You have not been given access to any outlet. Ask the owner to add you to one." />
      </div>
    );
  }

  const sp = await searchParams;
  const billId = typeof sp.bill === "string" && z.uuid().safeParse(sp.bill).success ? sp.bill : null;
  const canSell = ctx.can("sales.create") && ctx.can("products.view");

  const [catalog, unitsResult, recentResult, billResult] = await Promise.all([
    canSell ? loadPosCatalog(ctx, outlet.id) : Promise.resolve<CatalogProduct[]>([]),
    ctx.supabase.from("units").select("code, allow_decimal"),
    ctx.supabase.rpc("find_bills_for_return", { p_business_id: ctx.business.id, p_query: null }),
    billId ? ctx.supabase.rpc("return_bill", { p_invoice_id: billId }) : Promise.resolve(null),
  ]);
  const decimalUnits = new Set(
    ((unitsResult.data ?? []) as Array<{ code: string; allow_decimal: boolean }>).filter((u) => u.allow_decimal).map((u) => u.code),
  );
  let initialBill: ReturnBill | null = null;
  if (billResult && !billResult.error && billResult.data) initialBill = parseReturnBill(billResult.data, decimalUnits);

  const context = buildPosContext({
    business: ctx.business,
    outlet,
    canDiscount: ctx.can("sales.discount"),
    maxDiscountPercent: Number(ctx.role.max_discount_percent),
    canOverridePrice: ctx.can("sales.price_override"),
  });

  return (
    <ExchangeScreen
      key={`${outlet.id}:${initialBill?.id ?? ""}`}
      catalog={catalog}
      context={context}
      recentBills={recentResult.error ? [] : parseFoundBills(recentResult.data)}
      initialBill={initialBill}
      canSell={canSell}
      canOverrideWindow={ctx.can("sales.return_override")}
      printFormat={ctx.business.default_print_format}
    />
  );
}
