import { RetailSettingsForm } from "@/components/retail/retail-settings-form";
import { SettingsSection } from "@/components/settings/section";
import { requirePage } from "@/lib/auth/context";
import { loadScaleSettings } from "@/lib/retail/queries";

export const metadata = { title: "Shop extras" };

export default async function RetailSettingsPage() {
  const ctx = await requirePage("settings.manage");
  const scale = await loadScaleSettings(ctx);

  return (
    <SettingsSection
      title="Shop extras"
      description="Read the stickers your weighing scale prints, so a loose item goes on the bill in one scan."
    >
      <RetailSettingsForm initial={scale} />
    </SettingsSection>
  );
}
