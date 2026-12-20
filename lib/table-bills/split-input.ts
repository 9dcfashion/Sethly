/**
 * Input of `applySplitAction` (lib/table-bills/actions.ts), shared by the split
 * screen and the action: where each dish line goes, as whole quantities per
 * bill or an even share between bills. Prices are never sent: the server reads
 * the order again and works out the parts itself.
 */
import { z } from "zod";
import { uuid } from "@/lib/validation/common";
import { fromMilli, type SplitDraft } from "./split-plan";

export const billNo = z.coerce.number().int().min(1, "Pick a bill").max(20, "There can be at most 20 bills");

const quantity = z.union([z.string(), z.number()]).transform((v, ctx) => {
  const s = String(v).trim();
  if (!/^\d+(\.\d{1,3})?$/.test(s) || Number(s) <= 0) {
    ctx.addIssue({ code: "custom", message: "Enter a quantity greater than zero (up to 3 decimals)" });
    return z.NEVER;
  }
  return s;
});

const lineAllocSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("units"),
    parts: z.array(z.object({ bill_no: billNo, quantity })).min(1).max(20),
  }),
  z.object({
    mode: z.literal("share"),
    bills: z.array(billNo).min(2, "Pick at least 2 guests to share a dish").max(20),
    offset: z.number().int().min(0).max(19).default(0),
    /** Each guest's share when it is not the plain even one (picked so the bills add up to the one bill). */
    parts: z.array(z.object({ bill_no: billNo, quantity })).min(2).max(20).optional(),
  }),
]);

export const applySplitSchema = z.object({
  order_id: uuid,
  lines: z.array(z.object({ key: uuid, alloc: lineAllocSchema })).max(300, "Too many dishes at once"),
  /** Order lines the split screen showed: anything newer was added on another device meanwhile (case D05). */
  seen: z.array(uuid).max(1000).optional(),
});

export type ApplySplitInput = z.input<typeof applySplitSchema>;

/** The screen's draft as the action's input (quantities as decimal strings). */
export function splitDraftInput(orderId: string, draft: SplitDraft): ApplySplitInput {
  return {
    order_id: orderId,
    lines: Object.entries(draft).map(([key, alloc]) =>
      alloc.mode === "share"
        ? {
            key,
            alloc: {
              mode: "share" as const,
              bills: alloc.bills,
              offset: alloc.offset ?? 0,
              ...(alloc.parts
                ? { parts: Object.entries(alloc.parts).map(([bill, milli]) => ({ bill_no: Number(bill), quantity: fromMilli(milli) })) }
                : {}),
            },
          }
        : {
            key,
            alloc: {
              mode: "units" as const,
              parts: Object.entries(alloc.byBill)
                .filter(([, milli]) => milli > 0)
                .map(([bill, milli]) => ({ bill_no: Number(bill), quantity: fromMilli(milli) })),
            },
          },
    ),
  };
}
