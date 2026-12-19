"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { runAction, unwrap, type ActionResult } from "@/lib/actions";
import { istDateString } from "@/lib/dates";
import { optionalText, rupeesRequired, uuid } from "@/lib/validation/common";
import { PURCHASE_PAYMENT_MODES } from "@/lib/validation/purchases";

const payVendorSchema = z.object({
  client_uuid: uuid,
  vendor_id: uuid,
  amount: rupeesRequired("Amount").refine((v) => v > 0, "Amount must be more than zero"),
  mode: z.enum(PURCHASE_PAYMENT_MODES, "Pick how it was paid"),
  paid_on: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Enter a valid date")
    .refine((v) => v <= istDateString(), "The payment date cannot be in the future"),
  reference: optionalText(100),
});

export type PayVendorInput = z.input<typeof payVendorSchema>;

function refresh(vendorId?: string) {
  revalidatePath("/app/vendors", "layout");
  revalidatePath("/app/purchases", "layout");
  if (vendorId) revalidatePath(`/app/vendors/${vendorId}`);
}

/**
 * One payment to a supplier, settling their oldest bills first. pay_vendor checks
 * purchases.create again, refuses more than is due and writes the bill payments
 * and the audit entry. Safe to retry with the same client_uuid.
 */
export async function payVendorAction(
  input: unknown,
): Promise<ActionResult<{ id: string; settled: Array<{ bill_id: string; vendor_invoice_number: string | null; amount_paise: number }> }>> {
  return runAction(payVendorSchema, input, { perm: "purchases.create" }, async (data, ctx) => {
    const result = unwrap(
      await ctx.supabase.rpc("pay_vendor", {
        p: {
          client_uuid: data.client_uuid,
          vendor_id: data.vendor_id,
          amount_paise: data.amount,
          mode: data.mode,
          paid_on: data.paid_on,
          reference: data.reference,
          // The counter it was paid from: a cash payment comes out of that drawer (Day close).
          outlet_id: ctx.outlet?.id ?? null,
        },
      }),
    ) as { id: string; settled: Array<{ bill_id: string; vendor_invoice_number: string | null; amount_paise: number }> };
    refresh(data.vendor_id);
    return { id: result.id, settled: (result.settled ?? []).map((s) => ({ ...s, amount_paise: Number(s.amount_paise) })) };
  });
}

/** Remove a supplier payment entered by mistake: its bill payments go, the record stays marked removed. */
export async function removeSupplierPaymentAction(input: unknown): Promise<ActionResult<undefined>> {
  return runAction(z.object({ id: uuid, vendor_id: uuid }), input, { perm: "purchases.post" }, async (data, ctx) => {
    unwrap(await ctx.supabase.rpc("delete_supplier_payment", { p_id: data.id }));
    refresh(data.vendor_id);
    return undefined;
  });
}
