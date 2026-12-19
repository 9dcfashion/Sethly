import { Tag } from "lucide-react";
import { ClearanceRuleDialog } from "@/components/clearance/clearance-rule-form";
import { DeleteRuleButton, RuleActiveSwitch } from "@/components/clearance/rule-row-actions";
import { EmptyState } from "@/components/shared/empty-state";
import { PageHeader } from "@/components/shared/page-header";
import { StatusBadge } from "@/components/shared/status-badge";
import { requirePage } from "@/lib/auth/context";
import { formatTime, isRuleActive } from "@/lib/clearance/rules";

export const metadata = { title: "Clearance prices" };

interface RuleRow {
  id: string;
  name: string;
  percent_off: number | string;
  starts_at: string;
  ends_at: string;
  outlet_id: string | null;
  product_ids: string[];
  category_ids: string[];
  is_active: boolean;
}

export default async function ClearancePage() {
  const ctx = await requirePage("products.view");
  const canManage = ctx.can("products.manage");
  const [{ data: ruleRows }, { data: categoryRows }] = await Promise.all([
    ctx.supabase
      .from("clearance_rules")
      .select("id, name, percent_off, starts_at, ends_at, outlet_id, product_ids, category_ids, is_active")
      .eq("business_id", ctx.business.id)
      .order("starts_at"),
    ctx.supabase.from("product_categories").select("id, name").eq("business_id", ctx.business.id).order("name"),
  ]);
  const rules = (ruleRows ?? []) as RuleRow[];
  const categories = (categoryRows ?? []) as { id: string; name: string }[];
  const productIds = [...new Set(rules.flatMap((r) => r.product_ids))];
  const { data: productRows } = productIds.length
    ? await ctx.supabase.from("products").select("id, name").eq("business_id", ctx.business.id).in("id", productIds.slice(0, 500))
    : { data: [] };
  const productName = new Map(((productRows ?? []) as { id: string; name: string }[]).map((p) => [p.id, p.name]));
  const categoryName = new Map(categories.map((c) => [c.id, c.name]));
  const outlets = ctx.outlets.map((o) => ({ id: o.id, name: o.name }));
  const now = new Date();

  return (
    <>
      <PageHeader
        title="Clearance prices"
        description="Set once: from a time of day, chosen items sell at a % off. The till applies it by itself and the bill shows it."
        backHref="/app/inventory"
        actions={canManage ? <ClearanceRuleDialog outlets={outlets} categories={categories} /> : null}
      />
      {rules.length === 0 ? (
        <EmptyState icon={Tag} title="No clearance rules" description='For example: "50% off puffs and croissants after 8:30 pm". Fresh items sell instead of going to waste.' />
      ) : (
        <ul className="grid gap-2">
          {rules.map((r) => {
            const live = r.is_active && isRuleActive({ startsAt: r.starts_at, endsAt: r.ends_at }, now);
            const items = [...r.category_ids.map((id) => categoryName.get(id) ?? "A category"), ...r.product_ids.map((id) => productName.get(id) ?? "An item")];
            return (
              <li key={r.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border bg-card px-3 py-2.5">
                <div className="min-w-0 flex-1 basis-60">
                  <p className="flex flex-wrap items-center gap-2 font-medium">
                    {r.name}
                    {live ? <StatusBadge label="On now" tone="green" /> : null}
                    {!r.is_active ? <StatusBadge status="inactive" /> : null}
                  </p>
                  <p className="text-sm text-muted-foreground">
                    {Number(r.percent_off)}% off · {formatTime(r.starts_at)} to {formatTime(r.ends_at)}
                    {r.outlet_id ? ` · ${outlets.find((o) => o.id === r.outlet_id)?.name ?? "one outlet"}` : outlets.length > 1 ? " · every outlet" : ""}
                  </p>
                  <p className="truncate text-sm">{items.slice(0, 8).join(", ")}{items.length > 8 ? ` and ${items.length - 8} more` : ""}</p>
                </div>
                {canManage ? (
                  <div className="flex items-center gap-2">
                    <RuleActiveSwitch id={r.id} active={r.is_active} name={r.name} />
                    <ClearanceRuleDialog
                      outlets={outlets}
                      categories={categories}
                      rule={{
                        id: r.id,
                        name: r.name,
                        percentOff: String(Number(r.percent_off)),
                        startsAt: r.starts_at.slice(0, 5),
                        endsAt: r.ends_at.slice(0, 5),
                        outletId: r.outlet_id ?? "",
                        products: r.product_ids.map((id) => ({ id, name: productName.get(id) ?? "Item" })),
                        categoryIds: r.category_ids,
                      }}
                    />
                    <DeleteRuleButton id={r.id} name={r.name} />
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}
