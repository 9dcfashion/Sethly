"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { runAction, unwrap, type ActionResult } from "@/lib/actions";
import { uuid } from "@/lib/validation/common";

/**
 * D28 wave 3: the figures Sethly cannot see for CMP-08 (sales before Sethly, reverse charge,
 * payment date, interest) and the purchase bills from before Sethly for ITC-01. The database
 * checks the permission again (owner, accountant or whoever enters purchases).
 */
const EDIT = ["settings.manage", "reports.export", "purchases.create"] as const;
const paise = z.number().int().min(0).max(1_00_00_00_00_00_000);
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Pick a date");

function refresh() {
  revalidatePath("/app/reports/gst", "layout");
  revalidatePath("/app/dashboard");
}

const quarterSchema = z
  .object({
    quarter: isoDate,
    before_taxable_paise: paise.optional(),
    before_exempt_paise: paise.optional(),
    rcm_value_paise: paise.optional(),
    rcm_igst_paise: paise.optional(),
    rcm_cgst_paise: paise.optional(),
    rcm_sgst_paise: paise.optional(),
    rcm_cess_paise: paise.optional(),
    paid_on: isoDate.nullable().optional(),
    interest_paise: paise.nullable().optional(),
  })
  .refine((v) => !(v.rcm_igst_paise && ((v.rcm_cgst_paise ?? 0) > 0 || (v.rcm_sgst_paise ?? 0) > 0)), {
    message: "Reverse charge is either IGST (from another state) or CGST + SGST, not both",
    path: ["rcm_igst_paise"],
  });

export async function saveCmp08InputsAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(quarterSchema, input, { perm: EDIT }, async ({ quarter, ...rest }, ctx) => {
    const p = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined));
    unwrap(await ctx.supabase.rpc("save_composition_quarter", { p_business_id: ctx.business.id, p_quarter: quarter, p }));
    refresh();
    return null;
  });
}

const lineSchema = z.object({
  id: uuid.nullable().optional(),
  kind: z.enum(["input", "finished", "capital"]),
  supplier_gstin: z.string().trim().toUpperCase().max(15).nullable().optional(),
  supplier_name: z.string().trim().max(120).nullable().optional(),
  invoice_number: z.string().trim().min(1, "Enter the bill number").max(30, "The bill number is too long"),
  invoice_date: isoDate,
  description: z.string().trim().min(1, "Say what was bought").max(200),
  product_id: uuid.nullable().optional(),
  quantity: z.number().positive().max(9_999_999_999).nullable().optional(),
  unit_code: z.string().trim().max(10).nullable().optional(),
  taxable_paise: paise,
  gst_rate: z.number().min(0).max(100),
  igst_paise: paise,
  cgst_paise: paise,
  sgst_paise: paise,
  cess_paise: paise,
});

export async function saveItc01LineAction(input: unknown): Promise<ActionResult<{ id: string }>> {
  return runAction(lineSchema, input, { perm: EDIT }, async (data, ctx) => {
    const id = unwrap(await ctx.supabase.rpc("save_itc01_line", { p_business_id: ctx.business.id, p: { ...data, supplier_gstin: data.supplier_gstin || null } })) as string;
    refresh();
    return { id };
  });
}

export async function deleteItc01LineAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(z.object({ id: uuid }), input, { perm: EDIT }, async ({ id }, ctx) => {
    unwrap(await ctx.supabase.rpc("delete_itc01_line", { p_line_id: id }));
    refresh();
    return null;
  });
}
