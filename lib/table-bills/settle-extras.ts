import "server-only";
import { ActionError } from "@/lib/actions";
import type { AppContext } from "@/lib/auth/context";
import { chargesTax, sellerStateCode } from "@/lib/gst";
import { formatINR } from "@/lib/money";
import { SETTLE_GUEST_COLUMNS, type SettleGuestRecord } from "@/lib/settle/load";
import type { CompanyBill } from "./company";
import type { Tip } from "./tips";

/**
 * What the settle action needs for a company bill and a tip, kept out of
 * lib/settle so the shared settle code changes only by a few lines.
 */

export interface CompanyGuest {
  record: SettleGuestRecord | null;
  customerId: string | null;
  warning: string | null;
}

/**
 * The customer record a company bill goes on: the company picked from the
 * list, else the one saved with this GSTIN, else a new one (when the role may
 * save customers). Without a record the bill is still a proper B2B invoice:
 * the GSTIN, name and address are on the invoice itself. A tab needs a record.
 */
export async function resolveCompanyGuest(ctx: AppContext, company: CompanyBill, forTab: boolean): Promise<CompanyGuest> {
  const biz = ctx.business.id;
  const canSave = ctx.can("customers.manage");
  const columns = `${SETTLE_GUEST_COLUMNS}, gstin, address_line1`;
  type Row = SettleGuestRecord & { gstin: string | null; address_line1: string | null };

  let found: Row | null = null;
  if (company.customer_id) {
    const { data } = await ctx.supabase.from("customers").select(columns).eq("business_id", biz).eq("id", company.customer_id).maybeSingle<Row>();
    found = data ?? null;
  }
  if (!found) {
    const { data } = await ctx.supabase.from("customers").select(columns).eq("business_id", biz).eq("gstin", company.gstin).limit(1);
    found = ((data ?? []) as Row[])[0] ?? null;
  }

  if (found) {
    // Fill in what the saved record is missing, so the next bill fills itself.
    if (canSave && (!found.gstin || !found.address_line1)) {
      await ctx.supabase
        .from("customers")
        .update({
          gstin: found.gstin ?? company.gstin,
          address_line1: found.address_line1 ?? company.address,
          state_code: company.gstin.slice(0, 2),
          ...(company.pincode ? { pincode: company.pincode } : {}),
        })
        .eq("business_id", biz)
        .eq("id", found.id);
    }
    return { record: found, customerId: found.id, warning: null };
  }

  if (!canSave) {
    if (forTab) throw new ActionError("Your role cannot save companies, so this bill cannot go on a tab. Ask a manager.");
    return { record: null, customerId: null, warning: null };
  }
  const { data, error } = await ctx.supabase
    .from("customers")
    .insert({
      business_id: biz,
      name: company.name,
      gstin: company.gstin,
      address_line1: company.address,
      pincode: company.pincode,
      state_code: company.gstin.slice(0, 2),
      created_by: ctx.user.id,
    })
    .select(SETTLE_GUEST_COLUMNS)
    .single<SettleGuestRecord>();
  if (!error && data) return { record: data, customerId: data.id, warning: null };
  if (forTab) throw new ActionError("Could not save the company for the tab. Please try again.");
  return { record: null, customerId: null, warning: "The company was not saved for next time. The bill is fine." };
}

/** The outlet's state, worked out exactly as `postInvoice` does. */
export function outletSellerState(ctx: AppContext, outletId: string): string | null {
  const outlet = ctx.outlets.find((o) => o.id === outletId);
  if (!outlet) return null;
  const business = ctx.business;
  const taxed = chargesTax(business.gst_scheme);
  return sellerStateCode({
    gstin: taxed || business.gst_scheme === "composition" ? (outlet.gstin ?? business.gstin) : null,
    state_code: outlet.state_code,
  });
}

export interface RecordedTip {
  tip: { amountPaise: number; mode: string } | null;
  warning: string | null;
}

/**
 * Save the tip taken with a paid bill. Never throws: the bill is already
 * paid, so a problem only becomes a warning for the cashier.
 */
export async function recordBillTip(ctx: AppContext, invoiceId: string, tip: Tip): Promise<RecordedTip> {
  try {
    const { data, error } = await ctx.supabase.rpc("record_bill_tip", {
      p_invoice_id: invoiceId,
      p_amount_paise: tip.amount_paise,
      p_mode: tip.mode,
      p_reference: tip.reference,
    });
    if (error || !data) {
      return { tip: null, warning: `The tip of ${formatINR(tip.amount_paise)} was not saved. Note it down and tell the manager.` };
    }
    const row = data as { amount_paise: number; mode: string };
    return { tip: { amountPaise: Number(row.amount_paise), mode: row.mode }, warning: null };
  } catch {
    return { tip: null, warning: `The tip of ${formatINR(tip.amount_paise)} was not saved. Note it down and tell the manager.` };
  }
}
