"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { ActionError, runAction, unwrap, type ActionResult } from "@/lib/actions";
import { ilikeTerm } from "@/lib/list";
import { requiredText, uuid, uuidOptional } from "@/lib/validation/common";
import { timeToMinutes } from "./rules";

const time = z
  .string()
  .trim()
  .refine((v) => timeToMinutes(v) !== null, "Enter a time");

const ruleSchema = z
  .object({
    id: uuidOptional,
    name: requiredText("Name", 60),
    percent_off: z.coerce.number("Enter the % off").gt(0, "Enter more than 0%").max(90, "At most 90% off"),
    starts_at: time,
    ends_at: time,
    outlet_id: uuidOptional,
    product_ids: z.array(uuid).max(500),
    category_ids: z.array(uuid).max(100),
  })
  .superRefine((v, ctx) => {
    if ((timeToMinutes(v.ends_at) ?? 0) <= (timeToMinutes(v.starts_at) ?? 0)) {
      ctx.addIssue({ code: "custom", path: ["ends_at"], message: "Pick an end time after the start (a rule ends by midnight)" });
    }
    if (v.product_ids.length + v.category_ids.length === 0) {
      ctx.addIssue({ code: "custom", path: ["product_ids"], message: "Pick the items or categories it applies to" });
    }
  });

export type ClearanceRuleInput = z.input<typeof ruleSchema>;

function refresh() {
  revalidatePath("/app/inventory/clearance");
  revalidatePath("/app/pos");
}

/** Create or change a clearance rule. RLS: products.manage. */
export async function saveClearanceRuleAction(input: unknown): Promise<ActionResult<{ id: string }>> {
  return runAction(ruleSchema, input, { perm: "products.manage" }, async (data, ctx) => {
    if (data.outlet_id && !ctx.outlets.some((o) => o.id === data.outlet_id)) throw new ActionError("Choose an outlet you have access to");
    const row = {
      name: data.name,
      percent_off: data.percent_off,
      starts_at: data.starts_at,
      ends_at: data.ends_at.length === 5 ? `${data.ends_at}:59` : data.ends_at,
      outlet_id: data.outlet_id,
      product_ids: data.product_ids,
      category_ids: data.category_ids,
    };
    if (data.id) {
      const saved = unwrap(
        await ctx.supabase.from("clearance_rules").update(row).eq("id", data.id).eq("business_id", ctx.business.id).select("id"),
      ) as { id: string }[] | null;
      if (!saved || saved.length === 0) throw new ActionError("Rule not found");
      refresh();
      return { id: data.id };
    }
    const created = unwrap(
      await ctx.supabase.from("clearance_rules").insert({ ...row, business_id: ctx.business.id, created_by: ctx.user.id }).select("id").single(),
    ) as { id: string };
    refresh();
    return { id: created.id };
  });
}

export async function setClearanceRuleActiveAction(input: unknown): Promise<ActionResult<undefined>> {
  return runAction(z.object({ id: uuid, active: z.boolean() }), input, { perm: "products.manage" }, async (data, ctx) => {
    unwrap(await ctx.supabase.from("clearance_rules").update({ is_active: data.active }).eq("id", data.id).eq("business_id", ctx.business.id));
    refresh();
    return undefined;
  });
}

export async function deleteClearanceRuleAction(input: unknown): Promise<ActionResult<undefined>> {
  return runAction(z.object({ id: uuid }), input, { perm: "products.manage" }, async (data, ctx) => {
    unwrap(await ctx.supabase.from("clearance_rules").delete().eq("id", data.id).eq("business_id", ctx.business.id));
    refresh();
    return undefined;
  });
}

/** Products for the rule's item picker. */
export async function searchClearanceProductsAction(input: unknown): Promise<ActionResult<{ id: string; name: string }[]>> {
  return runAction(z.object({ q: z.string().trim().max(100) }), input, { perm: "products.manage" }, async ({ q }, ctx) => {
    const term = ilikeTerm(q);
    if (!term) return [];
    const rows = unwrap(
      await ctx.supabase
        .from("products")
        .select("id, name")
        .eq("business_id", ctx.business.id)
        .eq("is_active", true)
        .or(`name.ilike.%${term}%,sku.ilike.%${term}%,barcode.ilike.%${term}%`)
        .order("name")
        .limit(8),
    ) as { id: string; name: string }[] | null;
    return rows ?? [];
  });
}
