"use server";

import { revalidatePath } from "next/cache";
import { ActionError, describeDbError, runAction, type ActionResult } from "@/lib/actions";
import type { AppContext } from "@/lib/auth/context";
import { GstEngineError } from "@/lib/gst";
import { outletRestaurantRate } from "@/lib/gst/outlet";
import { formatINR } from "@/lib/money";
import { sendSoon } from "@/lib/notifications/send-soon";
import { billNumbers, computeOrderBill, isBillableItem, orderBillOptions, type OrderBill, type OrderBillOptions } from "@/lib/restaurant/bill";
import { itemDisplayName } from "@/lib/restaurant/labels";
import { loadOrder } from "@/lib/restaurant/queries";
import type { OrderDetail, OrderItemRow } from "@/lib/restaurant/types";
import { loadOrderAdvance } from "@/lib/advances/queries";
import { findOrderDiscountApproval } from "@/lib/approvals/server";
import { postInvoice } from "@/lib/sales/post";
import { companySaleFields } from "@/lib/table-bills/company";
import { loadTableBillExtras, withSplitColumns } from "@/lib/table-bills/load";
import { outletSellerState, recordBillTip, resolveCompanyGuest } from "@/lib/table-bills/settle-extras";
import { saleInputSchema } from "@/lib/validation/sales";
import { SETTLE_GUEST_COLUMNS, findGuestByPhone, loadGuest, loadPaidInvoices, type SettleGuestRecord } from "./load";
import {
  buildOrderSaleInput,
  discountBlockMessage,
  guestRecordName,
  isPlaceholderGuestName,
  orderNotes,
  settleErrorMessage,
  settleHintMessage,
  type SettleResult,
} from "./sale";
import { settleOrderBillSchema, type SettleOrderBillData } from "./schema";
import { channelSettleSchema } from "@/lib/channels/schema";
import { couponTermsByCode, findCouponForBill } from "@/lib/coupons/server";
import { normaliseMobile } from "@/lib/gst";
import { roomSettleSchema } from "@/lib/folio/schema";

/**
 * Taking payment for one bill of a restaurant order (docs/RESTAURANTS.md §1,
 * decision 1): the order's bill becomes a normal sale through `postInvoice`, so
 * GST, numbering, the WhatsApp receipt and the audit trail stay on one path.
 *
 * Safe to retry at any step: `ensure_order_bill` hands back the same
 * idempotency key for the bill, `postInvoice` returns the invoice already
 * posted with it, and `link_order_bill` is idempotent.
 */

interface RpcError {
  message?: string;
  code?: string;
  details?: string | null;
  hint?: string | null;
}

/** An RPC failure as a message staff can act on. */
function rpcFailure(error: RpcError | null, fallback: string): ActionError {
  const friendly = settleHintMessage(error?.hint);
  if (friendly) return new ActionError(friendly);
  if (!error) return new ActionError(fallback);
  const described = describeDbError(error);
  return new ActionError(described === "Something went wrong" ? fallback : described);
}

function priceBill(items: readonly OrderItemRow[], options: OrderBillOptions, billNo: number): OrderBill {
  try {
    return computeOrderBill(items, { ...options, billNo });
  } catch (error) {
    if (error instanceof GstEngineError) {
      const where = error.lineIndex !== undefined ? `Line ${error.lineIndex + 1}: ` : "";
      throw new ActionError(`This bill could not be worked out. ${where}${error.message}`);
    }
    throw error;
  }
}

/** Total of a bill still to pay, for the "Next bill" button (0 when it cannot be priced). */
function remainingTotal(items: readonly OrderItemRow[], options: OrderBillOptions, billNo: number): number {
  try {
    return computeOrderBill(items, { ...options, billNo }).totals.totalPaise;
  } catch {
    return 0;
  }
}

interface ResolvedGuest {
  record: SettleGuestRecord | null;
  customerId: string | null;
  warning: string | null;
}

/**
 * The guest record the bill goes on. A mobile number finds the guest (or saves
 * a new one); without one the order's own guest is used. A tab always needs a record.
 */
async function resolveGuest(ctx: AppContext, detail: OrderDetail, data: SettleOrderBillData): Promise<ResolvedGuest> {
  const { order } = detail;
  const phone = data.customer.phone ?? order.customer_phone ?? null;
  const name = data.customer.name ?? order.customer_name ?? null;
  const forTab = data.payments.some((p) => p.mode === "credit");
  const none = (warning: string | null = null): ResolvedGuest => ({ record: null, customerId: null, warning });

  const linked = order.customer_id ? await loadGuest(ctx, order.customer_id) : null;
  if (!phone) {
    // No number: the guest already on the order (when there is one) gets the bill.
    return { record: linked, customerId: order.customer_id, warning: null };
  }
  if (linked && linked.phone === phone) return { record: linked, customerId: linked.id, warning: null };

  const found = await findGuestByPhone(ctx, phone);
  if (found) return { record: found, customerId: found.id, warning: null };

  if (!ctx.can("customers.manage")) {
    if (forTab) throw new ActionError("Your role cannot save guests, so this bill cannot go on a tab. Ask a manager.");
    return none("The guest was not saved: your role cannot add guests.");
  }

  const { data: row, error } = await ctx.supabase
    .from("customers")
    .insert({
      business_id: ctx.business.id,
      name: guestRecordName(name, phone),
      phone,
      email: data.email,
      created_by: ctx.user.id,
    })
    .select(SETTLE_GUEST_COLUMNS)
    .single();
  if (!error && row) return { record: row as SettleGuestRecord, customerId: (row as SettleGuestRecord).id, warning: null };

  // Saved by another till a moment ago: use that record.
  if (error?.code === "23505") {
    const again = await findGuestByPhone(ctx, phone);
    if (again) return { record: again, customerId: again.id, warning: null };
  }
  if (forTab) throw new ActionError("Could not save the guest for the tab. Please try again.");
  return none("The guest could not be saved. The bill is fine.");
}

/** Fill in what the guest told us: offers on WhatsApp, a real name, an email. */
async function updateGuest(ctx: AppContext, guest: ResolvedGuest, data: SettleOrderBillData): Promise<string | null> {
  if (!guest.customerId) {
    return data.marketing_opt_in ? "The offers choice was not saved because the guest is not saved." : null;
  }
  if (!ctx.can("customers.manage")) {
    return data.marketing_opt_in ? "The offers choice was not saved: your role cannot change guests." : null;
  }
  const record = guest.record;
  const patch: { marketing_opt_in?: boolean; name?: string; email?: string } = {};
  if (data.marketing_opt_in && !record?.marketing_opt_in) patch.marketing_opt_in = true;
  if (record && data.customer.name && isPlaceholderGuestName(record.name)) patch.name = data.customer.name;
  if (record && data.email && !record.email) patch.email = data.email;
  if (Object.keys(patch).length === 0) return null;

  const { error } = await ctx.supabase
    .from("customers")
    .update(patch)
    .eq("business_id", ctx.business.id)
    .eq("id", guest.customerId);
  return error ? "The guest's details could not be updated. The bill is fine." : null;
}

/** Items that landed on this bill after it was priced (added on another device while paying). */
async function itemsAddedMeanwhile(ctx: AppContext, orderId: string, billNo: number, bill: OrderBill): Promise<string[]> {
  const billed = new Set(bill.sources.map((s) => s.itemId).filter((id): id is string => !!id));
  const { data, error } = await ctx.supabase
    .from("order_items")
    .select("id, name, variant_label, status")
    .eq("business_id", ctx.business.id)
    .eq("order_id", orderId)
    .eq("bill_no", billNo);
  if (error) return [];
  return ((data ?? []) as Array<Pick<OrderItemRow, "id" | "name" | "variant_label" | "status">>)
    .filter((i) => isBillableItem(i) && !billed.has(i.id))
    .map((i) => itemDisplayName(i));
}

/** This bill was already saved as an invoice by an earlier try (its idempotency key was used). */
async function billPostedEarlier(ctx: AppContext, orderId: string, billNo: number): Promise<boolean> {
  const { data: link } = await ctx.supabase
    .from("order_bills")
    .select("client_uuid")
    .eq("order_id", orderId)
    .eq("bill_no", billNo)
    .maybeSingle<{ client_uuid: string | null }>();
  if (!link?.client_uuid) return false;
  const { data: invoice } = await ctx.supabase.from("sales_invoices").select("id").eq("client_uuid", link.client_uuid).maybeSingle();
  return !!invoice;
}

/** Room service put on a hotel guest's room (lib/folio): the bill is the guest's, to be paid at check-out. */
interface RoomCharge {
  folioId: string;
  customerId: string;
}

async function settle(data: SettleOrderBillData, ctx: AppContext, room?: RoomCharge): Promise<SettleResult> {
  // Split parts ("shared by 3") and discounts of single split bills come with the order.
  const [detail, extras] = await Promise.all([loadOrder(ctx, data.order_id), loadTableBillExtras(ctx, data.order_id)]);
  if (!detail) throw new ActionError("This order was not found. Go back to the orders and open it again.");
  const { order } = detail;
  const items = withSplitColumns(detail.items, extras);
  if (order.status === "pending") throw new ActionError(settleHintMessage("order_pending") ?? "Accept this order first.");
  if (order.status === "cancelled") throw new ActionError("This order was cancelled. There is nothing to pay.");
  if (!ctx.outlets.some((o) => o.id === order.outlet_id)) throw new ActionError("You do not have access to this outlet");

  // A shelf item served at the table is billed at the outlet's restaurant rate (18 % at specified premises),
  // the same rate postInvoice expects for it.
  const restaurantServiceGstRate = outletRestaurantRate(ctx.outlets.find((o) => o.id === order.outlet_id));
  const options: OrderBillOptions = {
    ...orderBillOptions(order, ctx.business, { restaurantServiceGstRate }),
    billDiscounts: extras.billDiscounts,
  };
  // Wave 3: a coupon typed or scanned on the settle screen. Looked up again here (dates, outlet,
  // café bills, use limits) and priced into this bill only; the database has the final word.
  const linkedEarlier = detail.bills.some((b) => b.bill_no === data.bill_no && !!b.invoice_id);
  if (data.coupon_code && !linkedEarlier) {
    const found = await findCouponForBill(ctx, {
      code: data.coupon_code,
      outletId: order.outlet_id,
      where: "cafe",
      customerId: order.customer_id ?? null,
      phone: normaliseMobile(data.customer.phone ?? order.customer_phone ?? null),
    });
    if (found.ok) options.coupon = found.terms;
    else {
      // A retry of this bill after it was saved with the coupon (the link failed): its own use is
      // what the lookup counted. Price it as it was posted; postInvoice hands that bill back.
      const terms = (await billPostedEarlier(ctx, order.id, data.bill_no)) ? await couponTermsByCode(ctx, data.coupon_code) : null;
      if (!terms) throw new ActionError(found.message);
      options.coupon = terms;
    }
  }
  const bill = priceBill(items, options, data.bill_no);
  if (bill.itemCount === 0) throw new ActionError(settleHintMessage("bill_empty") ?? "This bill has no items.");
  if (options.coupon && !bill.coupon) {
    throw new ActionError(bill.couponProblem ?? `Coupon ${options.coupon.code} gives nothing on this bill. Remove it.`);
  }

  // Nothing is charged when the bill changed after the cashier read out the total.
  const linkedBefore = detail.bills.some((b) => b.bill_no === data.bill_no && !!b.invoice_id);
  if (!linkedBefore && bill.totals.totalPaise !== data.expected_total_paise) {
    throw new ActionError(
      `This bill has just changed. It is now ${formatINR(bill.totals.totalPaise)}. Check it with the guest and take the payment again.`,
    );
  }

  // Posting checks the discount against the role of whoever takes the payment.
  // Say so before anything goes to the kitchen (the screen already disables Pay).
  // A manager's approval of the order's discount (lib/approvals) lets anyone take it.
  const discountApproval = await findOrderDiscountApproval(ctx, order, [extras.billDiscounts[data.bill_no]]);
  const discountLimit = discountApproval ? 100 : ctx.can("sales.discount") ? Number(ctx.role.max_discount_percent) || 0 : 0;
  const blocked = discountBlockMessage(bill, discountLimit);
  if (blocked) throw new ActionError(blocked);

  // A company's GST bill goes on the company's record (found by its GSTIN, or saved now).
  const guest = room
    ? { record: null, customerId: room.customerId, warning: null }
    : data.company
      ? await resolveCompanyGuest(ctx, data.company, data.payments.some((p) => p.mode === "credit"))
      : await resolveGuest(ctx, detail, data);
  const warnings: string[] = guest.warning ? [guest.warning] : [];

  // Pay first, cook after (QSR): new items go to the kitchen with the payment.
  let kot: SettleResult["kot"] = null;
  if (items.some((i) => i.status === "new")) {
    if (!ctx.can("orders.take")) {
      warnings.push("New items were not sent to the kitchen: your role cannot send KOTs. Ask a captain to send them.");
    } else {
      const sent = await ctx.supabase.rpc("send_kot", { p_order_id: order.id });
      if (sent.error) {
        if (sent.error.hint !== "nothing_to_send") throw rpcFailure(sent.error, "Could not send the items to the kitchen. Please try again.");
      } else {
        const k = sent.data as { kot_id?: string; kot_no?: number } | null;
        if (k?.kot_id) kot = { id: k.kot_id, no: Number(k.kot_no) };
      }
    }
  }

  // The idempotency key of this bill: a retry posts (and gets back) the same invoice.
  const key = await ctx.supabase.rpc("ensure_order_bill", { p_order_id: order.id, p_bill_no: data.bill_no });
  if (key.error || !key.data) throw rpcFailure(key.error, "Could not start the bill. Please try again.");

  const recordName = guest.record && !isPlaceholderGuestName(guest.record.name) ? guest.record.name : null;
  const input = buildOrderSaleInput({
    bill,
    clientUuid: String(key.data),
    outletId: order.outlet_id,
    guest: {
      customerId: guest.customerId,
      name: data.customer.name ?? order.customer_name ?? recordName,
      phone: data.customer.phone ?? order.customer_phone ?? guest.record?.phone ?? null,
      email: data.email ?? (data.notify.email ? (guest.record?.email ?? null) : null),
    },
    payments: data.payments,
    notify: data.notify,
    whatsappOptIn: data.whatsapp_opt_in,
    notes: orderNotes(order, detail.table?.name),
  });
  // Charged to a room: the database links the bill to the stay (meta.folio_id) or refuses it.
  if (room) input.meta = { ...(input.meta ?? {}), folio_id: room.folioId };
  // A booking's advance (lib/advances) is the bill's first payment, by its receipt number.
  if (data.advance_paise > 0 && !linkedBefore) {
    const advance = await loadOrderAdvance(ctx, order.id);
    let reference = advance?.voucherNumber ?? null;
    if (!advance || advance.availablePaise < data.advance_paise || data.advance_paise > bill.totals.totalPaise) {
      // A retry of a bill already posted (its advance is used): postInvoice hands that bill back.
      const { data: earlier } = await ctx.supabase.from("sales_invoices").select("id").eq("client_uuid", String(key.data)).maybeSingle();
      if (!earlier) throw new ActionError("The advance on this booking has changed. Reload the page and take the payment again.");
      reference = null;
    }
    input.payments = [{ mode: "advance", amount_paise: data.advance_paise, reference }, ...(input.payments ?? [])];
  }
  if (data.company) {
    const sellerState = outletSellerState(ctx, order.outlet_id);
    if (!sellerState) throw new ActionError("You do not have access to this outlet");
    Object.assign(input, companySaleFields(data.company, sellerState, { phone: input.customer?.phone ?? null, email: input.customer?.email ?? null }));
  }
  const parsed = saleInputSchema.safeParse(discountApproval ? { ...input, approval_id: discountApproval.id } : input);
  if (!parsed.success) throw new ActionError(parsed.error.issues[0]?.message ?? "Please check the bill");

  // An app order (section 9(5)): the app pays the GST on its food lines (lib/channels).
  const posted = await postInvoice(ctx, parsed.data, "pos_online", { operatorTaxedLines: bill.operatorTaxed });
  if (!posted.ok) {
    throw new ActionError(settleErrorMessage(posted.code, posted.message, { limitPercent: discountLimit }));
  }

  // Link the invoice to the bill; the order is settled once every bill is paid.
  const linked = await ctx.supabase.rpc("link_order_bill", {
    p_order_id: order.id,
    p_bill_no: data.bill_no,
    p_invoice_id: posted.invoiceId,
  });
  if (linked.error) {
    if (linked.error.hint === "order_closed") {
      throw new ActionError(
        `Bill ${posted.invoiceNumber} is saved, but this order was cancelled on another device. If the guest did not pay, cancel bill ${posted.invoiceNumber} in Sales.`,
      );
    }
    throw new ActionError(
      `Bill ${posted.invoiceNumber} is saved, but the order could not be marked as paid. Tap Pay again to finish. The guest will not be charged twice.`,
    );
  }
  const settled = (linked.data as { settled?: boolean } | null)?.settled === true;

  const guestWarning = await updateGuest(ctx, guest, data);
  if (guestWarning) warnings.push(guestWarning);
  if (!posted.duplicate) {
    const extra = await itemsAddedMeanwhile(ctx, order.id, data.bill_no, bill);
    if (extra.length > 0) {
      warnings.push(`Added while you were billing, not on this bill: ${extra.join(", ")}. Take payment for it on a new order.`);
    }
  }
  // A retry gets back the invoice posted the first time, even when the order changed since.
  let totalPaise = bill.totals.totalPaise;
  if (posted.duplicate) {
    warnings.push("This bill had already been paid by an earlier try. Nothing new was charged.");
    const earlier = (await loadPaidInvoices(ctx, [posted.invoiceId]))[posted.invoiceId];
    if (earlier && earlier.total_paise !== totalPaise) {
      totalPaise = earlier.total_paise;
      warnings.push(
        `That bill was saved earlier for ${formatINR(earlier.total_paise)}. This bill now comes to ${formatINR(bill.totals.totalPaise)}. Check bill ${posted.invoiceNumber} in Sales and sort out the difference with the guest.`,
      );
    }
  }
  warnings.push(...posted.warnings.map((w) => w.message));

  // A tip is recorded on its own, never on the invoice (no GST on a voluntary tip).
  let tip: SettleResult["tip"] = null;
  if (data.tip) {
    const recorded = await recordBillTip(ctx, posted.invoiceId, data.tip);
    tip = recorded.tip;
    if (recorded.warning) warnings.push(recorded.warning);
  }

  // The money is taken: from here on nothing may throw.
  const paidNos = new Set(detail.bills.filter((b) => !!b.invoice_id).map((b) => b.bill_no));
  paidNos.add(data.bill_no);
  const remainingBills = settled
    ? []
    : billNumbers(items)
        .filter((n) => !paidNos.has(n))
        .map((n) => ({ billNo: n, totalPaise: remainingTotal(items, { ...options, coupon: null }, n) }));

  const whatsappQueued = parsed.data.notify.whatsapp && ctx.business.notify_whatsapp_enabled;
  const emailQueued = parsed.data.notify.email && ctx.business.notify_email_enabled;
  // A bill with a guest may also have queued their reward points message when it was linked
  // above (loyalty trigger on order_bills), even without a receipt: send it now, not at the
  // next cron run. Also on a retry, which may be the call that linked the bill.
  const pointsMessage = !!guest.customerId && ctx.business.notify_whatsapp_enabled;
  if ((!posted.duplicate && (whatsappQueued || emailQueued)) || pointsMessage) sendSoon();

  revalidatePath("/app/orders", "layout");
  revalidatePath("/app/sales");
  if (kot) {
    revalidatePath("/app/kitchen");
    revalidatePath("/app/pickup");
  }

  return {
    invoiceId: posted.invoiceId,
    invoiceNumber: posted.invoiceNumber,
    publicToken: posted.publicToken,
    totalPaise,
    settled,
    remainingBills,
    duplicate: posted.duplicate,
    warnings,
    kot,
    whatsappQueued: whatsappQueued && !posted.duplicate,
    emailQueued: emailQueued && !posted.duplicate,
    customerPhone: parsed.data.customer.phone,
    tip,
  };
}

/**
 * Take payment for bill `bill_no` of an order (cash, UPI, card, split or tab),
 * post it as a sale and mark the bill paid. Returns the invoice and the bills
 * still to be paid.
 */
export async function settleOrderBillAction(input: unknown): Promise<ActionResult<SettleResult>> {
  return runAction(settleOrderBillSchema, input, { perm: "sales.create" }, settle);
}

/**
 * Close an app order (Swiggy, Zomato…: lib/channels). The app collects from the guest and
 * pays the restaurant later, so the bill is paid by bank transfer with the app and its order
 * number as the reference; the payout screen checks the money when it arrives. One tap.
 */
export async function settleChannelOrderAction(input: unknown): Promise<ActionResult<SettleResult>> {
  return runAction(channelSettleSchema, input, { perm: "sales.create" }, async (data, ctx) => {
    const { data: row, error } = await ctx.supabase
      .from("orders")
      .select("sales_channel_id, channel_order_ref, channel:sales_channels!sales_channel_id(name)")
      .eq("business_id", ctx.business.id)
      .eq("id", data.order_id)
      .maybeSingle();
    if (error) throw new ActionError("Could not load the order. Please try again.");
    const order = row as { sales_channel_id: string | null; channel_order_ref: string | null; channel: { name: string } | null } | null;
    if (!order?.sales_channel_id) throw new ActionError("This is not an app order. Take the payment on the bill screen.");
    const app = order.channel?.name ?? "App";
    const reference = `${app} order${order.channel_order_ref ? ` ${order.channel_order_ref}` : ""}`.slice(0, 100);
    const payments = (data.expected_total_paise > 0
      ? // Paid on the app: it comes in the app's payout, not at the counter (lib/channels, mode 'channel').
        [{ mode: "channel", amount_paise: data.expected_total_paise, reference }]
      : []) as unknown as SettleOrderBillData["payments"];
    return settle(
      {
        order_id: data.order_id,
        bill_no: data.bill_no,
        expected_total_paise: data.expected_total_paise,
        payments,
        customer: { name: null, phone: null },
        email: null,
        notify: { whatsapp: false, email: false },
        whatsapp_opt_in: false,
        marketing_opt_in: false,
        advance_paise: 0,
      },
      ctx,
    );
  });
}

/**
 * Room service at a hotel (lib/folio): "Charge to room 203". The bill goes on the guest of
 * that room, to be paid at check-out (no money now); the database links it to the stay and
 * refuses it once the guest has checked out. Two taps: Charge to room, then the room.
 */
export async function settleOrderToRoomAction(input: unknown): Promise<ActionResult<SettleResult>> {
  return runAction(roomSettleSchema, input, { perm: "sales.create" }, async (data, ctx) => {
    const { data: row, error } = await ctx.supabase
      .from("folios")
      .select("id, outlet_id, room_no, guest_name, guest_phone, customer_id, status")
      .eq("business_id", ctx.business.id)
      .eq("id", data.folio_id)
      .maybeSingle();
    if (error) throw new ActionError("Could not load the room. Please try again.");
    const folio = row as { id: string; outlet_id: string; room_no: string; guest_name: string; guest_phone: string | null; customer_id: string; status: string } | null;
    if (!folio) throw new ActionError("This room was not found. Pick the room again.");
    if (folio.status !== "open") throw new ActionError(`Room ${folio.room_no} has checked out. Take the payment another way.`);
    const payments = [{ mode: "credit", amount_paise: data.expected_total_paise, reference: `Room ${folio.room_no}` }] as unknown as SettleOrderBillData["payments"];
    return settle(
      {
        order_id: data.order_id,
        bill_no: data.bill_no,
        expected_total_paise: data.expected_total_paise,
        payments,
        customer: { name: folio.guest_name, phone: folio.guest_phone },
        email: null,
        notify: { whatsapp: false, email: false },
        whatsapp_opt_in: false,
        marketing_opt_in: false,
        advance_paise: 0,
      },
      ctx,
      { folioId: folio.id, customerId: folio.customer_id },
    );
  });
}
