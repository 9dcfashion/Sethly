import { ShieldAlert } from "lucide-react";
import { z } from "zod";
import { LogRefusedPage } from "@/components/controls/log-refused-page";
import { EmptyState } from "@/components/shared/empty-state";
import { requireContext } from "@/lib/auth/context";
import { isSensitiveAction } from "@/lib/controls/refusal";

export const metadata = { title: "No access" };

export default async function NoAccessPage({ searchParams }: { searchParams: Promise<{ tried?: string | string[]; bill?: string | string[] }> }) {
  const ctx = await requireContext();
  const sp = await searchParams;
  // Wave 3 (D23): only a page that does something sensitive to a paid bill (a refund …) says what was
  // tried; landing on a page the role does not have (Home, reports) is not a refused attempt.
  const tried = typeof sp.tried === "string" && isSensitiveAction(sp.tried) ? sp.tried : null;
  const billId = typeof sp.bill === "string" && z.uuid().safeParse(sp.bill).success ? sp.bill : null;
  let billLabel: string | null = null;
  if (tried && billId) {
    const { data } = await ctx.supabase.from("sales_invoices").select("invoice_number").eq("id", billId).eq("business_id", ctx.business.id).maybeSingle();
    billLabel = (data as { invoice_number: string } | null)?.invoice_number ?? null;
  }
  return (
    <>
      <EmptyState
        icon={ShieldAlert}
        title="You don't have access to this page"
        description={
          tried
            ? "Only a manager or the owner can do this on a paid bill. Ask them: they can do it from their own login."
            : "Your role does not include this section. Ask the owner of the business if you need it."
        }
        className="mt-10"
      />
      {/* A refused attempt for the owner's log. */}
      {ctx.outlet && tried ? <LogRefusedPage outletId={ctx.outlet.id} action={tried} billId={billId} billLabel={billLabel} /> : null}
    </>
  );
}
