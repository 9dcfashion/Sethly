import "server-only";
import type { ServerClient } from "@/lib/supabase/server";
import type { Cmp08Data } from "./cmp08";
import type { CompositionStatus } from "./composition";
import type { Itc01Data } from "./itc01";

/**
 * D28 wave 3: what the GST screens need about composition. Each part is null when it does not
 * apply (never under composition, the quarter was regular) or when the role cannot read it
 * (the stock claim needs purchases): a missing part is left out, never an error page.
 */
export async function loadCompositionReturns(
  supabase: ServerClient,
  businessId: string,
  opts: { period: string; status?: boolean; cmp08?: boolean; itc01?: boolean },
): Promise<{ status: CompositionStatus | null; cmp08: Cmp08Data | null; itc01: Itc01Data | null }> {
  const none = Promise.resolve({ data: null, error: null });
  const [status, cmp08, itc01] = await Promise.all([
    opts.status === false ? none : supabase.rpc("composition_status", { p_business_id: businessId, p_period: opts.period }),
    opts.cmp08 === false ? none : supabase.rpc("composition_cmp08_data", { p_business_id: businessId, p_period: opts.period }),
    opts.itc01 ? supabase.rpc("composition_itc01_data", { p_business_id: businessId }) : none,
  ]);
  return {
    status: status.error ? null : ((status.data as CompositionStatus | null) ?? null),
    cmp08: cmp08.error ? null : ((cmp08.data as Cmp08Data | null) ?? null),
    itc01: itc01.error ? null : ((itc01.data as Itc01Data | null) ?? null),
  };
}
