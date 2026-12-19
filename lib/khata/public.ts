import "server-only";
import { istDateString } from "@/lib/dates";
import { createAdminClient } from "@/lib/supabase/admin";
import { resolvePeriod, type PeriodKey } from "./logic";
import type { PublicStatement } from "./types";

/** Khata links are 64 hex characters (public.random_token()). Checked before any query. */
export function isKhataTokenShape(token: string | null | undefined): token is string {
  return typeof token === "string" && /^[0-9a-f]{64}$/.test(token);
}

/** The period shown on the public page and PDF: last 3 months unless the visitor picks another. */
export function publicPeriod(key: string | null | undefined): { key: PeriodKey; from: string; to: string } {
  const allowed = key === "this_month" || key === "last_month" || key === "3m" || key === "fy" || key === "all";
  return resolvePeriod(allowed ? key : "3m", istDateString());
}

/**
 * The statement behind a public link (server only: service role). Null for an
 * unknown or turned-off link: both look the same to the visitor.
 */
export async function loadPublicStatement(token: string, period: { from: string; to: string }): Promise<PublicStatement | null> {
  const { data, error } = await createAdminClient().rpc("khata_public_statement", {
    p_token: token,
    p_from: period.from,
    p_to: period.to,
  });
  if (error) throw new Error(error.message);
  return (data as PublicStatement | null) ?? null;
}
