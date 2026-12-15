import type { AppContext } from "@/lib/auth/context";

type Db = AppContext["supabase"];

/** A café needs somewhere to send kitchen tickets: add "Kitchen" when the business has no station yet. True when one exists now. */
export async function ensureKitchenStation(supabase: Db, businessId: string, userId: string): Promise<boolean> {
  const { count, error } = await supabase
    .from("kitchen_stations")
    .select("id", { count: "exact", head: true })
    .eq("business_id", businessId);
  if (error) return false;
  if ((count ?? 0) > 0) return true;
  const { error: insertError } = await supabase
    .from("kitchen_stations")
    .insert({ business_id: businessId, name: "Kitchen", sort_order: 10, created_by: userId });
  // 23505: a second tab or a double tap added "Kitchen" a moment ago, which is what we wanted.
  return !insertError || insertError.code === "23505";
}
