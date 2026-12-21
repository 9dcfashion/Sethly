"use server";

import { revalidatePath } from "next/cache";
import { ActionError, runAction, unwrap, type ActionResult } from "@/lib/actions";
import { chargesTax, sellerStateCode } from "@/lib/gst";
import { formatINR } from "@/lib/money";
import { postInvoice } from "@/lib/sales/post";
import { saleInputSchema } from "@/lib/validation/sales";
import { ROOM_SAC, roomBillTotals, roomGstRate, splitCheckoutTenders } from "./money";
import { loadFolioStatement, loadOpenRooms } from "./queries";
import { cancelFolioSchema, checkInSchema, checkOutSchema, collectSchema, openRoomsSchema, outletRoomsSchema, updateFolioSchema } from "./schema";
import type { OpenRoom } from "./types";

/**
 * Hotel rooms and guest folios (D19). Every write goes through a database function that
 * checks the permission (sales.create, or settings.manage to turn rooms on) and the outlet.
 */

function refresh(folioId?: string) {
  revalidatePath("/app/rooms");
  if (folioId) revalidatePath(`/app/rooms/${folioId}`);
}

/** Check a guest in: one form, saves the guest and opens the room's folio. */
export async function checkInAction(input: unknown): Promise<ActionResult<{ id: string; roomNo: string }>> {
  return runAction(checkInSchema, input, { perm: "sales.create" }, async (data, ctx) => {
    const folio = unwrap(await ctx.supabase.rpc("folio_check_in", { p: data })) as { id: string; room_no: string };
    refresh();
    return { id: folio.id, roomNo: folio.room_no };
  });
}

/** Change a stay while the guest is in: room, price per night, guest and GST details. */
export async function updateFolioAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(updateFolioSchema, input, { perm: "sales.create" }, async ({ folio_id, ...rest }, ctx) => {
    unwrap(await ctx.supabase.rpc("folio_update", { p_folio_id: folio_id, p: rest }));
    refresh(folio_id);
    return null;
  });
}

/** Cancel a stay opened by mistake (nothing billed on it). */
export async function cancelFolioAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(cancelFolioSchema, input, { perm: "sales.create" }, async ({ folio_id, reason }, ctx) => {
    unwrap(await ctx.supabase.rpc("folio_cancel", { p_folio_id: folio_id, p_reason: reason }));
    refresh(folio_id);
    return null;
  });
}

/** Rooms the till can charge to: the open stays at the outlet. */
export async function openRoomsAction(input: unknown): Promise<ActionResult<OpenRoom[]>> {
  return runAction(openRoomsSchema, input, { perm: "sales.create" }, async ({ outlet_id }, ctx) => {
    if (!ctx.outlets.some((o) => o.id === outlet_id)) throw new ActionError("You do not have access to this outlet");
    return loadOpenRooms(ctx, outlet_id);
  });
}

export interface CheckOutResult {
  invoiceId: string | null;
  invoiceNumber: string | null;
  /** Still owed after check-out (paid later from the rooms list). */
  owedPaise: number;
  duplicate: boolean;
  warnings: string[];
}

const RECIPIENT_HINT = "Tap Change stay and add the guest's address and state, then check out again.";

/**
 * Check-out (one tap after choosing how the guest pays): the room nights become a tax invoice
 * (SAC 996311, 18 % above ₹7,500 a night, 5 % up to it) and the money settles the earlier
 * bills first, then the room bill, in one database transaction. Money not taken stays owed.
 * A retry gives the same bill back and takes nothing twice.
 */
export async function checkOutAction(input: unknown): Promise<ActionResult<CheckOutResult>> {
  return runAction(checkOutSchema, input, { perm: "sales.create" }, async (data, ctx) => {
    const st = await loadFolioStatement(ctx, data.folio_id);
    if (!st) throw new ActionError("This room bill was not found. Go back to the rooms and open it again.");
    const f = st.folio;
    if (f.status !== "open") throw new ActionError(`Room ${f.room_no} has already checked out.`);
    const outlet = ctx.outlets.find((o) => o.id === f.outlet_id);
    if (!outlet) throw new ActionError("You do not have access to this outlet");
    const earlier = st.owed_paise;

    // No night to bill (day use): the earlier bills are paid and the room is freed.
    if (data.nights === 0) {
      if (earlier !== data.expected_total_paise) {
        throw new ActionError(`This room bill has just changed. It is now ${formatINR(earlier)}. Check it with the guest and take the payment again.`);
      }
      const split = splitCheckoutTenders(data.payments, earlier, 0);
      if (split.overPaise > 0) throw new ActionError(`That is ${formatINR(split.overPaise)} more than the room bill.`);
      const done = unwrap(
        await ctx.supabase.rpc("folio_collect", { p_folio_id: f.id, p_payments: split.collect, p_client_uuid: f.room_client_uuid, p_check_out: true }),
      ) as { owed_paise: number; duplicate: boolean };
      refresh(f.id);
      return { invoiceId: null, invoiceNumber: null, owedPaise: Number(done.owed_paise), duplicate: !!done.duplicate, warnings: [] };
    }

    const business = ctx.business;
    const taxed = chargesTax(business.gst_scheme);
    const totals = roomBillTotals(f.nightly_rate_paise, data.nights, { chargeTax: taxed, roundOff: business.round_off_enabled });
    if (earlier + totals.totalPaise !== data.expected_total_paise) {
      throw new ActionError(
        `This room bill has just changed. It is now ${formatINR(earlier + totals.totalPaise)}. Check it with the guest and take the payment again.`,
      );
    }
    const split = splitCheckoutTenders(data.payments, earlier, totals.totalPaise);
    if (split.overPaise > 0) throw new ActionError(`That is ${formatINR(split.overPaise)} more than the room bill.`);
    const roomPaid = split.room.reduce((s, t) => s + t.amount_paise, 0);
    const roomOwed = totals.totalPaise - roomPaid;

    // A company's GST bill: a hotel stay is taxed where the hotel is (IGST Act s.12(3)), so a
    // GSTIN from another state still gets CGST + SGST.
    const sellerState = sellerStateCode({ gstin: taxed || business.gst_scheme === "composition" ? (outlet.gstin ?? business.gstin) : null, state_code: outlet.state_code });
    const b2b = taxed && !!f.guest_gstin;
    const nightsText = `${data.nights} ${data.nights === 1 ? "night" : "nights"}`;
    const parsed = saleInputSchema.safeParse({
      client_uuid: f.room_client_uuid,
      outlet_id: f.outlet_id,
      supply_type: b2b ? "b2b" : "b2c",
      customer_id: f.customer_id,
      customer: {
        name: b2b ? (f.guest_company ?? f.guest_name) : f.guest_name,
        phone: f.guest_phone,
        gstin: b2b ? f.guest_gstin : null,
        address: f.guest_address,
        state_code: f.guest_state_code ?? (f.guest_gstin ? f.guest_gstin.slice(0, 2) : null),
      },
      place_of_supply_override:
        b2b && f.guest_gstin && f.guest_gstin.slice(0, 2) !== sellerState
          ? { state_code: sellerState, reason: "Hotel stay: taxed where the hotel is (IGST Act s.12(3))" }
          : null,
      lines: [
        {
          product_id: null,
          description: `Room ${f.room_no} · ${nightsText}`,
          hsn_code: ROOM_SAC,
          quantity: String(data.nights),
          unit_code: "NOS",
          unit_price_paise: f.nightly_rate_paise,
          price_includes_tax: false,
          discount_paise: 0,
          gst_rate: taxed ? roomGstRate(f.nightly_rate_paise) : 0,
          cess_rate: 0,
        },
      ],
      payments: [
        ...split.room.map((t) => ({ mode: t.mode, amount_paise: t.amount_paise, reference: t.reference ?? null })),
        ...(roomOwed > 0 ? [{ mode: "credit" as const, amount_paise: roomOwed, reference: `Room ${f.room_no}` }] : []),
      ],
      meta: { folio_id: f.id, folio_room: true },
      notes: `Room ${f.room_no} · stay ${f.folio_no} · ${f.guest_name}`,
      totals: {
        subtotalPaise: totals.subtotalPaise,
        discountPaise: totals.discountPaise,
        taxablePaise: totals.taxablePaise,
        cgstPaise: totals.cgstPaise,
        sgstPaise: totals.sgstPaise,
        igstPaise: totals.igstPaise,
        cessPaise: totals.cessPaise,
        roundOffPaise: totals.roundOffPaise,
        totalPaise: totals.totalPaise,
      },
    });
    if (!parsed.success) throw new ActionError(parsed.error.issues[0]?.message ?? "Please check the room bill");

    const posted = await postInvoice(ctx, parsed.data, "pos_online", {
      rpc: "folio_check_out",
      extra: { folio: { folio_id: f.id, nights: data.nights, collect: split.collect } },
    });
    if (!posted.ok) {
      const recipient = /customer's name, address and state/.test(posted.message);
      throw new ActionError(recipient ? `${posted.message} ${RECIPIENT_HINT}` : posted.message);
    }
    refresh(f.id);
    revalidatePath("/app/sales");
    return {
      invoiceId: posted.invoiceId,
      invoiceNumber: posted.invoiceNumber,
      owedPaise: posted.duplicate ? 0 : split.owedPaise,
      duplicate: posted.duplicate,
      warnings: posted.warnings.map((w) => w.message),
    };
  });
}

/** Take money for a stay that is still owed (checked out unpaid, or part paid). */
export async function collectFolioAction(input: unknown): Promise<ActionResult<{ owedPaise: number; duplicate: boolean }>> {
  return runAction(collectSchema, input, { perm: "sales.create" }, async (data, ctx) => {
    const done = unwrap(
      await ctx.supabase.rpc("folio_collect", { p_folio_id: data.folio_id, p_payments: data.payments, p_client_uuid: data.client_uuid, p_check_out: false }),
    ) as { owed_paise: number; duplicate: boolean };
    refresh(data.folio_id);
    return { owedPaise: Number(done.owed_paise), duplicate: !!done.duplicate };
  });
}

/** The owner turns rooms on (or off) for an outlet: "Rooms" in the menu, "Charge to room" at billing. */
export async function setOutletRoomsAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(outletRoomsSchema, input, { perm: "settings.manage" }, async ({ outlet_id, on }, ctx) => {
    unwrap(await ctx.supabase.rpc("set_outlet_has_rooms", { p_outlet_id: outlet_id, p_on: on }));
    revalidatePath("/app", "layout");
    return null;
  });
}
