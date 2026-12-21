import Link from "next/link";
import { ProductTradeCard } from "@/components/trade/product-trade-card";
import { ProductReturnCard } from "@/components/refunds/product-return-card";
import { PrescriptionToggle } from "@/components/batches/prescription-toggle";
import { notFound } from "next/navigation";
import { Barcode } from "lucide-react";
import { navModeOf, sellsGoods } from "@/components/app/nav";
import { PageHeader } from "@/components/shared/page-header";
import { StatusBadge } from "@/components/shared/status-badge";
import { Button } from "@/components/ui/button";
import { ProductForm } from "@/components/products/product-form";
import { ProductStatusActions } from "@/components/products/product-status-actions";
import { RetailProductPanels } from "@/components/retail/product-panels";
import { requirePage } from "@/lib/auth/context";
import { packStock } from "@/lib/advances/packs";
import { formatUnitPrice, paiseToRupees } from "@/lib/money";
import { categoryOptions, loadCategories, loadGstRates, loadUnits } from "@/lib/products/queries";
import type { Product } from "@/lib/types/db";

export const metadata = { title: "Product" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function ProductPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requirePage("products.view");
  const { id } = await params;
  if (!UUID.test(id)) notFound();

  const canManage = ctx.can("products.manage");
  const canViewCost = ctx.can("products.view_cost");
  const canSeeStock = ctx.can("inventory.view");

  const [{ data: productRow }, categories, rates, units] = await Promise.all([
    ctx.supabase.from("products").select("*").eq("id", id).eq("business_id", ctx.business.id).maybeSingle(),
    loadCategories(ctx),
    loadGstRates(ctx),
    loadUnits(ctx),
  ]);
  const product = productRow as Product | null;
  if (!product) notFound();

  // Cost is a separate table; never read it without the permission.
  let purchasePrice = "";
  if (canViewCost) {
    const { data: cost } = await ctx.supabase
      .from("product_costs")
      .select("purchase_price_paise")
      .eq("product_id", id)
      .eq("business_id", ctx.business.id)
      .maybeSingle();
    const paise = (cost as { purchase_price_paise: number } | null)?.purchase_price_paise;
    if (typeof paise === "number") purchasePrice = paiseToRupees(paise);
  }

  let stock: Array<{ outlet_id: string; name: string; quantity: number; note?: string | null }> | null = null;
  if (canSeeStock && ctx.outlets.length > 0) {
    // Coils / boxes (D12): 647 m with a 90 m coil reads "7 coils + 17 mtr" (the open coil).
    const packRows = product.is_menu_item
      ? []
      : (((await ctx.supabase.from("product_units").select("unit_code, factor").eq("business_id", ctx.business.id).eq("product_id", id).eq("is_active", true))
          .data ?? []) as Array<{ unit_code: string; factor: number | string }>);
    const packs = packRows.map((r) => ({ unitCode: r.unit_code, factor: Number(r.factor) }));
    const { data: levels } = await ctx.supabase
      .from("stock_levels")
      .select("outlet_id, quantity")
      .eq("business_id", ctx.business.id)
      .eq("product_id", id)
      .in(
        "outlet_id",
        ctx.outlets.map((o) => o.id),
      );
    const byOutlet = new Map(
      ((levels ?? []) as { outlet_id: string; quantity: number }[]).map((l) => [l.outlet_id, Number(l.quantity)]),
    );
    stock = ctx.outlets.map((o) => {
      const quantity = byOutlet.get(o.id) ?? 0;
      return { outlet_id: o.id, name: o.name, quantity, note: packs.length ? packStock(quantity, product.unit_code, packs) : null };
    });
  }

  // Keep the product's own rate and unit selectable even if they were retired later.
  const productRate = Number(product.gst_rate);
  const rateOptions = rates
    .filter((r) => r.is_active || r.rate === productRate)
    .map((r) => ({ rate: r.rate, label: r.label }));
  if (!rateOptions.some((r) => r.rate === productRate)) rateOptions.push({ rate: productRate, label: `${productRate}%` });
  const unitOptions = units
    .filter((u) => u.is_active || u.code === product.unit_code)
    .map((u) => ({ code: u.code, name: u.name }));

  return (
    <div className="max-w-3xl">
      <PageHeader
        title={product.name}
        backHref="/app/products"
        description={canManage ? undefined : "You can view this product but not change it."}
        actions={
          <>
            <StatusBadge status={product.is_active ? "active" : "inactive"} />
            {sellsGoods(navModeOf(ctx.business.business_type, ctx.outlet?.kind)) && product.barcode ? (
              <Button variant="outline" asChild>
                <Link href={`/app/products/labels?items=${product.id}:1`}>
                  <Barcode aria-hidden /> Print labels
                </Link>
              </Button>
            ) : null}
          </>
        }
      />
      <ProductForm
        // Remount after every save so the form never holds stale values.
        key={product.updated_at}
        productId={product.id}
        businessId={ctx.business.id}
        defaults={{
          name: product.name,
          sku: product.sku ?? "",
          barcode: product.barcode ?? "",
          category_id: product.category_id ?? "",
          hsn_code: product.hsn_code ?? "",
          unit_code: product.unit_code,
          gst_rate: String(productRate),
          cess_rate: String(Number(product.cess_rate)),
          // D09: a price kept with fractions of a paisa (2.0627) is shown exactly, so saving keeps it.
          sale_price:
            product.sale_price_exact_paise != null
              ? formatUnitPrice(Number(product.sale_price_exact_paise), { symbol: false })
              : paiseToRupees(product.sale_price_paise),
          price_includes_tax: product.price_includes_tax,
          mrp: product.mrp_paise === null ? "" : paiseToRupees(product.mrp_paise),
          purchase_price: purchasePrice,
          track_inventory: product.track_inventory,
          low_stock_threshold: product.low_stock_threshold === null ? "" : String(Number(product.low_stock_threshold)),
          is_active: product.is_active,
          image_path: product.image_path ?? "",
          gst_slab: product.gst_slab ?? null,
          tare_grams: product.tare_grams == null ? "" : String(product.tare_grams),
          scale_code: product.scale_code ?? "",
        }}
        categories={categoryOptions(categories)}
        units={unitOptions}
        gstRates={rateOptions}
        outlets={[]}
        stock={stock}
        canManage={canManage}
        canViewCost={canViewCost}
        chargeTax={ctx.business.gst_scheme === "regular"}
      />
      {/* Retail: box/pack sizes and sizes/colours (components/retail). */}
      <RetailProductPanels ctx={ctx} product={product} />
      {/* A stock item made or re-packed here (rice pouches from a sack, croissants from dough): its recipe, which "Made today" uses (D08). */}
      {product.track_inventory && !product.is_menu_item && ctx.can("menu.manage") ? (
        <section aria-labelledby="made-from-title" className="mt-6 rounded-xl border bg-card p-4">
          <h2 id="made-from-title" className="text-sm font-semibold">
            Made or re-packed here?
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Say what one {product.name} is made from, e.g. 1 kg of loose rice for a 1 kg pouch. Stock → Made today then adds these and takes
            the ingredients out.
          </p>
          <Button variant="outline" className="mt-3" asChild>
            <Link href={`/app/menu/${product.id}/recipe`}>What it is made from</Link>
          </Button>
        </section>
      ) : null}
      {/* Specialist trades: serial numbers and warranty, kit / hamper items (when those tools are on). */}
      <ProductTradeCard ctx={ctx} product={product} />
      {/* Refunds: made to order / tinted / cut to length items cannot be returned without a manager. */}
      {!product.is_menu_item ? (
        <ProductReturnCard
          productId={product.id}
          noReturn={!!(product as { no_return?: boolean }).no_return}
          reason={(product as { no_return_reason?: string | null }).no_return_reason ?? null}
          canManage={canManage}
        />
      ) : null}
      {/* Pharmacy (D09): batch-tracked medicines, medicines by HSN (before their first batch is bought), and anything already marked, can ask for the prescription at the till. */}
      {!product.is_menu_item && (product.track_batches || product.requires_prescription || /^300[34]/.test(product.hsn_code ?? "")) ? (
        <PrescriptionToggle productId={product.id} initial={!!product.requires_prescription} disabled={!canManage} />
      ) : null}
      {canManage ? <ProductStatusActions id={product.id} name={product.name} isActive={product.is_active} /> : null}
    </div>
  );
}
