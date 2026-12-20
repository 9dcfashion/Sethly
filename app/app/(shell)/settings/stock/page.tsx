import { SettingsSection } from "@/components/settings/section";
import { StockSettingsForm } from "@/components/stock-count/stock-settings-form";
import { requirePage } from "@/lib/auth/context";

export const metadata = { title: "Stock settings" };

export default async function StockSettingsPage() {
  const ctx = await requirePage("settings.manage");
  const { data } = await ctx.supabase
    .from("stock_settings")
    .select("recount_percent, count_approval_paise, transfer_markup_percent")
    .eq("business_id", ctx.business.id)
    .maybeSingle<{ recount_percent: number | string; count_approval_paise: number | null; transfer_markup_percent: number | string }>();

  return (
    <SettingsSection title="Stock" description="Stock counts and transfers between your outlets.">
      <StockSettingsForm
        initial={{
          recountPercent: data ? Number(data.recount_percent) : 5,
          approvalRupees: data ? (data.count_approval_paise === null ? "" : String(Number(data.count_approval_paise) / 100)) : "100",
          markupPercent: data ? Number(data.transfer_markup_percent) : 10,
        }}
      />
    </SettingsSection>
  );
}
