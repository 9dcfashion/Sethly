import { headers } from "next/headers";
import Link from "next/link";
import { PackageSearch, Settings, Store } from "lucide-react";
import { navModeOf } from "@/components/app/nav";
import { EmptyState } from "@/components/shared/empty-state";
import { Button } from "@/components/ui/button";
import { requirePage, type AppContext } from "@/lib/auth/context";
import { loadClearanceRules } from "@/lib/clearance/server";
import { buildPosContext } from "@/lib/pos/cart";
import { loadPosCatalog } from "@/lib/pos/load";
import { loadPosTrade } from "@/lib/trade/pos-load";
import { loadMarketplaces } from "@/lib/channels/queries";
import { POS_SHELL_HEADER } from "@/lib/offline/protocol";
import { loadLiveOffers, loadScaleSettings } from "@/lib/retail/queries";
import type { SellerSnapshot } from "@/lib/offline/receipt";
import type { CatalogProduct, PosSettings, QuickItem } from "@/lib/pos/types";
import { PosClient } from "./pos-client";

/** The business's "Pay at the counter (walk-in)" customer (only where the outlet sends bills to the kitchen). Never stops billing. */
async function loadPayLater(ctx: AppContext, outletId: string): Promise<{ id: string; name: string } | null> {
  const { data, error } = await ctx.supabase.rpc("pay_later_customer", { p_outlet_id: outletId });
  if (error || !data || typeof data !== "object") return null;
  const r = data as { id?: unknown; name?: unknown };
  return typeof r.id === "string" && typeof r.name === "string" ? { id: r.id, name: r.name } : null;
}

export default async function PosPage() {
  const ctx = await requirePage("sales.create");
  const outlet = ctx.outlet;
  const canSettings = ctx.can("settings.manage");

  if (!outlet) {
    return (
      <div className="p-4">
        <EmptyState icon={Store} title="No outlet to bill from" description="You have not been given access to any outlet. Ask the owner to add you to one." />
      </div>
    );
  }

  // The offline shell (the service worker asks for it with a header) carries no products: the till then runs from its saved catalog.
  const shell = (await headers()).get(POS_SHELL_HEADER) === "1";
  const [seriesResult, catalog, ratesResult, unitsResult, quickResult, clearance, offers, scale, trade, marketplaces] = await Promise.all([
    ctx.supabase
      .from("invoice_series")
      .select("id")
      .eq("business_id", ctx.business.id)
      .eq("outlet_id", outlet.id)
      .eq("document_type", "invoice")
      .is("pos_device_id", null)
      .eq("is_active", true)
      .limit(1),
    shell ? Promise.resolve<CatalogProduct[]>([]) : loadPosCatalog(ctx, outlet.id),
    // For manual items (things not in the product list). Small reference tables, safe to send to the till.
    ctx.supabase.from("gst_rates").select("rate").eq("is_active", true).order("sort_order", { ascending: true }),
    ctx.supabase.from("units").select("code, name, allow_decimal").eq("is_active", true).order("sort_order", { ascending: true }),
    // Preset "quick item" buttons (Settings → Quick billing items). Small, and needed offline too, so the shell loads them as well.
    ctx.supabase
      .from("quick_items")
      .select("id, name, gst_rate, hsn_code, unit_code, price_includes_tax, default_rate_paise")
      .eq("business_id", ctx.business.id)
      .eq("is_active", true)
      .order("sort_order", { ascending: true })
      .order("name", { ascending: true }),
    // Timed clearance prices ("50 % off after 8:30 pm"): the till applies them when an item is added.
    loadClearanceRules(ctx, outlet.id),
    // Retail: offers (re-checked on every cart change) and the weighing-scale label layout. Small; the shell needs them too.
    loadLiveOffers(ctx.supabase, ctx.business.id),
    loadScaleSettings(ctx),
    // Specialist trades: tools on, finance companies, gold rates (nothing is loaded when no tool is on).
    shell ? Promise.resolve(undefined) : loadPosTrade(ctx),
    // Marketplaces (Amazon, ONDC …) for the "Online order" button (lib/channels). Needs the internet, so not in the shell.
    shell ? Promise.resolve([]) : loadMarketplaces(ctx),
  ]);
  if (seriesResult.error) throw new Error(`Could not check the bill number series: ${seriesResult.error.message}`);

  if (!seriesResult.data || seriesResult.data.length === 0) {
    return (
      <div className="p-4">
        <EmptyState
          icon={Settings}
          title="Bill numbers are not set up for this outlet"
          description={
            canSettings
              ? `Add a bill number series for ${outlet.name} in Settings, then come back to start billing.`
              : `${outlet.name} has no bill number series yet. Ask the owner to add one in Settings.`
          }
          action={
            canSettings ? (
              <Button asChild>
                <Link href="/app/settings/series">Open invoice series settings</Link>
              </Button>
            ) : undefined
          }
        />
      </div>
    );
  }

  if (!ctx.can("products.view")) {
    return (
      <div className="p-4">
        <EmptyState
          icon={PackageSearch}
          title="Your role cannot see products"
          description="Billing needs the product list. Ask the owner to allow your role to view products."
        />
      </div>
    );
  }

  const units = (unitsResult.data ?? []) as PosSettings["units"];
  const decimalUnits = new Set(units.filter((u) => u.allow_decimal).map((u) => u.code));
  // A failed read (e.g. the quick items table is not there yet) must never stop billing: the till just shows no quick items.
  const quickRows = (quickResult.error ? [] : (quickResult.data ?? [])) as Array<{
    id: string;
    name: string;
    gst_rate: number | string;
    hsn_code: string | null;
    unit_code: string;
    price_includes_tax: boolean;
    default_rate_paise: number | string | null;
  }>;
  const quickItems: QuickItem[] = quickRows.map((q) => ({
    id: q.id,
    name: q.name,
    gstRate: Number(q.gst_rate) || 0,
    hsnCode: q.hsn_code,
    unitCode: q.unit_code,
    allowDecimal: decimalUnits.has(q.unit_code),
    priceIncludesTax: q.price_includes_tax,
    defaultRatePaise: q.default_rate_paise === null ? null : Number(q.default_rate_paise) || null,
  }));

  const context = {
    ...buildPosContext({
      business: ctx.business,
      outlet,
      // Anyone billing may offer a discount: above their limit (0% without sales.discount)
      // the discount dialog asks a manager for their PIN (lib/approvals).
      canDiscount: ctx.can("sales.discount") || ctx.can("sales.create"),
      maxDiscountPercent: ctx.can("sales.discount") ? Number(ctx.role.max_discount_percent) : 0,
      canOverridePrice: ctx.can("sales.price_override"),
    }),
    clearance,
  };
  context.retail = { offers, scale };
  const settings: PosSettings = {
    businessId: ctx.business.id,
    businessName: ctx.business.trade_name || ctx.business.legal_name,
    outletName: outlet.name,
    upiId: ctx.business.upi_id,
    defaultPrintFormat: ctx.business.default_print_format,
    canViewCustomers: ctx.can("customers.view"),
    // Quick-add reads the new row back, which needs customers.view as well.
    canManageCustomers: ctx.can("customers.manage") && ctx.can("customers.view"),
    emailReceiptsEnabled: ctx.business.notify_email_enabled,
    whatsappReceiptsEnabled: ctx.business.notify_whatsapp_enabled,
    gstRates: ((ratesResult.data ?? []) as Array<{ rate: number }>).map((r) => Number(r.rate)),
    units,
    quickItems,
    ...(trade ? { trade } : {}),
    ...(marketplaces.length > 0 ? { marketplaces } : {}),
    // D28: the owner can switch a composition business to regular GST right on the refused pay screen.
    ...(ctx.business.gst_scheme === "composition" && ctx.can("settings.manage") ? { canSwitchScheme: true } : {}),
    ...(outlet.has_rooms ? { roomsOutletId: outlet.id } : {}),
  };

  // Café counter (D20): dishes on bills go to the kitchen, and "Pay later" saves a bill unpaid (Settings → Restaurant and café).
  const billKot = outlet.kind === "restaurant" && outlet.bill_kot === true;
  const payLater = billKot ? await loadPayLater(ctx, outlet.id) : null;

  const b = ctx.business;
  // What the thermal slip prints about the seller, so an offline bill can be printed with no server.
  const seller: SellerSnapshot = {
    business: {
      id: b.id,
      legal_name: b.legal_name,
      trade_name: b.trade_name,
      gst_scheme: b.gst_scheme,
      state_code: b.state_code,
      address_line1: b.address_line1,
      address_line2: b.address_line2,
      city: b.city,
      pincode: b.pincode,
      phone: b.phone,
      email: b.email,
      logo_path: b.logo_path,
      brand_color: b.brand_color,
      // Bank details are not printed on a slip and are never sent to the till.
      bank_name: null,
      bank_account_name: null,
      bank_account_number: null,
      ifsc: null,
      upi_id: b.upi_id,
      invoice_terms: b.invoice_terms,
      invoice_footer: b.invoice_footer,
      invoice_tagline: b.invoice_tagline,
      signatory_label: b.signatory_label,
      hsn_digits: b.hsn_digits,
    },
    outlet: {
      id: outlet.id,
      name: outlet.name,
      address_line1: outlet.address_line1,
      address_line2: outlet.address_line2,
      city: outlet.city,
      pincode: outlet.pincode,
      state_code: outlet.state_code,
      phone: outlet.phone,
    },
    sellerGstin: b.gst_scheme === "unregistered" ? null : (outlet.gstin ?? b.gstin),
    cashierName: ctx.profile.full_name?.trim() || null,
    userId: ctx.user.id,
  };

  return (
    <PosClient
      // A different outlet is a different till: fresh bill, its own held bills.
      key={outlet.id}
      catalog={catalog}
      // Empty for the offline shell, so a saved catalog always wins over it.
      catalogVersion={shell ? "" : new Date().toISOString()}
      context={context}
      settings={settings}
      scope={{ businessId: ctx.business.id, outletId: outlet.id }}
      seller={seller}
      // A shop-and-café counter: a guest's packed goods can join their table's bill (one payment).
      toOrder={
        navModeOf(ctx.business.business_type, outlet.kind) === "both" && ctx.can("orders.take") ? { canSettle: ctx.can("sales.create") } : null
      }
      // A café counter (D20), when the owner turned it on: dishes billed here reach the kitchen screen as a KOT, online or offline.
      kitchen={billKot ? { sellsShelf: navModeOf(ctx.business.business_type, outlet.kind) === "both" } : null}
      payLater={payLater}
    />
  );
}
