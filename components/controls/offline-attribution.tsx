import { formatDate, formatDateTime } from "@/lib/dates";
import type { AppContext } from "@/lib/auth/context";
import { offlineAttribution } from "@/lib/controls/offline-attribution";

/**
 * On a bill's page: who made an offline bill on the till and who was signed in when it synced
 * (wave 3). The server keeps "made by" in meta.offline.billed_by; created_by is the person
 * whose login sent it. Renders nothing for a bill that was not made offline.
 */
export async function OfflineAttribution({
  ctx,
  invoice,
}: {
  ctx: Pick<AppContext, "supabase">;
  invoice: { source: string; meta?: unknown; created_by: string | null; created_at: string };
}) {
  const facts = offlineAttribution(invoice);
  if (!facts) return null;
  const ids = [...new Set([facts.billedBy, invoice.created_by].filter((v): v is string => !!v))];
  const { data } = ids.length ? await ctx.supabase.from("profiles").select("id, full_name, email").in("id", ids) : { data: [] };
  const people = (data ?? []) as Array<{ id: string; full_name: string | null; email: string | null }>;
  const nameOf = (id: string | null) => {
    const p = people.find((x) => x.id === id);
    return p ? p.full_name?.trim() || p.email?.split("@")[0] || "Staff" : id ? "someone not on the staff list" : null;
  };
  const billedBy = facts.billedBy ? nameOf(facts.billedBy) : null;
  const syncedBy = nameOf(invoice.created_by) ?? "Staff";
  return (
    <p className="text-muted-foreground">
      {billedBy ? `Billed offline by ${billedBy}` : "Made offline"}
      {facts.madeAt ? ` on ${formatDateTime(facts.madeAt)}` : ""} · synced by {syncedBy} on {formatDateTime(invoice.created_at)}
      {facts.redatedFrom ? ` · printed dated ${formatDate(facts.redatedFrom)}, that day was closed` : ""}
    </p>
  );
}
