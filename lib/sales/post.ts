import "server-only";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { AppContext } from "@/lib/auth/context";
import { clearanceAllowancePaise } from "@/lib/clearance/rules";
import { loadClearanceRules } from "@/lib/clearance/server";
import { istDateString } from "@/lib/dates";
import {
  GstEngineError,
  amountInWords,
  chargesTax,
  computeInvoice,
  diffTotals,
  discountPercent,
  isInterState as isInterStateSupply,
  resolveDocumentType,
  resolvePlaceOfSupply,
  sellerStateCode,
  TOTAL_MISMATCH_TOLERANCE_PAISE,
  UNREGISTERED_RECIPIENT_DETAILS_THRESHOLD_PAISE,
  RESTAURANT_SERVICE_SAC,
  crossesCompositionLimit,
  expectedLineRate,
  isServedLine,
  outletRestaurantRate,
  type InvoiceTotals,
  type TaxSplit,
} from "@/lib/gst";
import { formatINR } from "@/lib/money";
import { chargedNoTax, decideCompositionSync, loadSwitchFacts, madeAtOf, planMeta, planWarning, type CompositionSyncPlan } from "@/lib/gst/composition-sync";
import { verifyRetailSale } from "@/lib/retail/verify";
import { verifySaleCoupon } from "@/lib/coupons/server";
import { createAdminClient } from "@/lib/supabase/admin";
import type { InvoiceSource } from "@/lib/types/db";
import type { SaleData } from "@/lib/validation/sales";

export type PostErrorCode =
  | "forbidden"
  | "invalid"
  | "totals_mismatch"
  | "number_conflict"
  | "number_invalid"
  | "device_invalid"
  | "insufficient_stock"
  | "discount_over_limit"
  | "price_override_denied"
  | "series_missing"
  | "serial_unavailable"
  /** Wave 2 (controls): an offline bill dated in the past needs the manager's OK / its day is closed. */
  | "backdated"
  | "backdated_closed"
  | "composition_limit"
  | "server_error";

export interface PostWarning {
  code: string;
  message: string;
}

export type PostResult =
  | {
      ok: true;
      invoiceId: string;
      invoiceNumber: string;
      publicToken: string;
      /** True when this client_uuid had already been posted (a safe retry). */
      duplicate: boolean;
      warnings: PostWarning[];
    }
  | {
      ok: false;
      code: PostErrorCode;
      message: string;
      /** For totals_mismatch: what the server computed, so the client can show the difference. */
      serverTotals?: Omit<InvoiceTotals, "lines">;
    };

const HINT_CODES: Record<string, PostErrorCode> = {
  approval_invalid: "discount_over_limit",
  approval_used: "discount_over_limit",
  approval_expired: "discount_over_limit",
  number_conflict: "number_conflict",
  number_invalid: "number_invalid",
  device_invalid: "device_invalid",
  device_inactive: "device_invalid",
  insufficient_stock: "insufficient_stock",
  discount_over_limit: "discount_over_limit",
  price_override_denied: "price_override_denied",
  series_missing: "series_missing",
  serial_unavailable: "serial_unavailable",
  backdated_needs_ok: "backdated",
  backdated_closed_day: "backdated_closed",
};

/**
 * Post the bill through another RPC that takes the same payload plus extra keys
 * and calls post_sales_invoice itself in the same transaction (the one-screen
 * exchange: `post_exchange` with `exchange: {...}`).
 */
export interface PostInvoiceOptions {
  /** post_exchange_approved: the same, with a manager's approval for a late return. */
  rpc?: "post_exchange" | "post_exchange_approved" | "folio_check_out";
  extra?: Record<string, unknown>;
  /** Section 9(5) app orders (lib/channels): lines whose GST the app pays, by line index. */
  operatorTaxedLines?: readonly boolean[];
}

export function hashDeviceKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

function safeEqualHex(a: string, b: string): boolean {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

/**
 * The one place a sale becomes an invoice. Used by the POS action, the back
 * office and the offline sync endpoint.
 *
 *  1. Re-checks the caller's permission and outlet access (never trusts the client).
 *  2. Recomputes every amount with the shared GST engine and compares with the
 *     totals the client showed the cashier. Any difference is rejected.
 *  3. Calls the post_sales_invoice RPC (service role), which allocates/validates
 *     the number, writes invoice + lines + payments + stock + outbox in one transaction.
 *
 * `data` must already be parsed with saleInputSchema.
 *
 * `opts.operatorTaxedLines` (server code only, never from the client): lines of an app
 * order on which the app pays GST under section 9(5) (lib/restaurant/bill.ts). They must
 * carry GST 0 and skip the "rate of this product changed" check. The database marks the
 * lines of an app order and refuses GST on them (migration 20261219090000).
 */
export async function postInvoice(ctx: AppContext, data: SaleData, source: InvoiceSource, opts: PostInvoiceOptions = {}): Promise<PostResult> {
  if (!ctx.can("sales.create")) {
    return { ok: false, code: "forbidden", message: "You are not allowed to create bills" };
  }
  const outlet = ctx.outlets.find((o) => o.id === data.outlet_id);
  if (!outlet) {
    return { ok: false, code: "forbidden", message: "You do not have access to this outlet" };
  }
  const business = ctx.business;
  const offline = source === "pos_offline";

  // ── Customer rules ────────────────────────────────────────────────────────
  if (data.supply_type === "b2b" && !data.customer.gstin) {
    return { ok: false, code: "invalid", message: "A B2B bill needs the customer's GSTIN" };
  }
  if (data.supply_type === "b2b" && !data.customer.name) {
    return { ok: false, code: "invalid", message: "A B2B bill needs the customer's name" };
  }
  if (data.payments.some((p) => p.mode === "credit") && !data.customer_id) {
    return { ok: false, code: "invalid", message: "Select a customer to give credit" };
  }

  // D28 (lib/gst/composition-sync.ts): a bill from a till or tablet that may not know the shop left composition.
  const noTax = business.gst_scheme === "regular" && chargedNoTax(data, opts.operatorTaxedLines);
  const plan: CompositionSyncPlan =
    business.gst_scheme === "regular" && (noTax || data.device)
      ? decideCompositionSync({
          offline,
          noTax,
          hasDevice: !!data.device,
          madeAt: madeAtOf(data.meta),
          invoiceDate: data.invoice_date,
          ...(await loadSwitchFacts(createAdminClient(), business.id, data.device?.id ?? null, noTax)),
        })
      : { kind: "none" };
  if (plan.kind === "refuse") return { ok: false, code: "totals_mismatch", message: plan.message };
  const carveOut = plan.kind === "tax" && plan.carveOut;
  const renumber = plan.kind === "tax" && plan.renumber;

  // ── Tax position ──────────────────────────────────────────────────────────
  const taxed = plan.kind === "composition" ? false : chargesTax(business.gst_scheme);
  const sellerState = sellerStateCode({ gstin: taxed || business.gst_scheme === "composition" ? (outlet.gstin ?? business.gstin) : null, state_code: outlet.state_code });
  const placeOfSupply = resolvePlaceOfSupply({
    sellerState,
    supplyType: data.supply_type,
    customerGstin: data.customer.gstin,
    customerStateCode: data.customer.state_code,
    deliveryStateCode: data.delivery_state_code,
    overrideStateCode: data.place_of_supply_override?.state_code,
  });
  const interState = isInterStateSupply(sellerState, placeOfSupply.stateCode);
  // A composition dealer cannot supply to another state (CGST Act s.10(2)(c)); an offline bill is already printed.
  if (business.gst_scheme === "composition" && interState && !offline) {
    return {
      ok: false,
      code: "invalid",
      message: "Under the composition scheme you cannot sell to another state. If the goods are handed over at your shop, set the place of supply to your own state.",
    };
  }

  // ── Recompute with the same engine the client used ────────────────────────
  let totals: InvoiceTotals;
  const engineInput = (split: TaxSplit) => ({
    lines: data.lines.map((l) => ({
      quantity: l.quantity,
      // A price with fractions of a paisa (₹2.0627 a tablet) is billed exactly; the line amount is whole paise.
      unitPricePaise: l.unit_price_exact_paise ?? l.unit_price_paise,
      priceIncludesTax: carveOut || l.price_includes_tax,
      discountPaise: l.discount_paise,
      gstRate: l.gst_rate,
      cessRate: l.cess_rate,
    })),
    billDiscountPaise: data.bill_discount_paise,
    chargeTax: taxed,
    isInterState: interState,
    roundOff: business.round_off_enabled,
    split,
  });
  try {
    totals = computeInvoice(engineInput("equal"));
    // A till still running the app from before CGST = SGST (or an offline bill queued then)
    // computed the old split. Its printed bill is accepted exactly as the customer got it.
    if (diffTotals(totals, data.totals, TOTAL_MISMATCH_TOLERANCE_PAISE).length > 0 && !interState && taxed) {
      const legacy = computeInvoice(engineInput("floor"));
      if (diffTotals(legacy, data.totals, TOTAL_MISMATCH_TOLERANCE_PAISE).length === 0) totals = legacy;
    }
  } catch (error) {
    if (error instanceof GstEngineError) {
      const where = error.lineIndex !== undefined ? `Line ${error.lineIndex + 1}: ` : "";
      return { ok: false, code: "invalid", message: `${where}${error.message}` };
    }
    throw error;
  }

  const { lines: computedLines, ...serverTotals } = totals;
  // A bill printed without GST after the switch: the GST comes out of the same price, so only the total must match.
  if (carveOut && serverTotals.totalPaise !== data.totals.totalPaise) {
    return {
      ok: false,
      code: "invalid",
      message: `This bill was printed as a bill of supply after the shop switched to regular GST. With GST worked out of the price it comes to ${formatINR(serverTotals.totalPaise)}, not ${formatINR(data.totals.totalPaise)}. Make it again on the till.`,
    };
  }
  const differences = carveOut ? [] : diffTotals(serverTotals, data.totals, TOTAL_MISMATCH_TOLERANCE_PAISE);
  if (differences.length > 0) {
    return {
      ok: false,
      code: "totals_mismatch",
      message: "The bill total does not match the server's calculation. Please review the bill and try again.",
      serverTotals,
    };
  }

  // Retail (lib/retail): offers re-worked here (only those count outside the discount limit),
  // clothing-slab rates, no style billed. An offline bill is already printed: flagged, not refused.
  const retail = await verifyRetailSale({ businessId: business.id, outletId: outlet.id, data, chargeTax: taxed });
  const retailWarnings: PostWarning[] = [];
  if (retail.problems.length > 0) {
    if (!offline) return { ok: false, code: "invalid", message: retail.problems[0] };
    retailWarnings.push(...retail.problems.map((message) => ({ code: "retail_check", message })));
  }

  // Wave 3 (coupons): a coupon code on the bill (meta.coupon_id, each line's meta.coupon_paise) is
  // worked out again here; only then is it outside the cashier's limit. The database records the
  // use and enforces the use limits under a lock (coupon_on_invoice).
  const coupon = await verifySaleCoupon({ businessId: business.id, outletId: outlet.id, data });
  if (coupon.problems.length > 0) {
    if (!offline) return { ok: false, code: "invalid", message: coupon.problems[0] };
    retailWarnings.push(...coupon.problems.map((message) => ({ code: "coupon_check", message })));
  }

  // A friendly early check; the database enforces the same limit authoritatively.
  // Neither offers (the shop's own prices, re-worked above) nor the owner's timed clearance
  // rules count against the cashier's limit: the same figure post_sales_invoice checks.
  // On a line with an offer, clearance is the % of what the offer left.
  const clearancePaise =
    !offline && totals.discountPaise > 0
      ? clearanceAllowancePaise(
          data.lines.map((l, i) => {
            const offer = Math.min(l.offer_discount_paise ?? 0, l.discount_paise);
            const couponShare = Math.min(coupon.perLine[i] ?? 0, l.discount_paise - offer);
            return { productId: l.product_id, grossPaise: computedLines[i].grossPaise - offer, lineDiscountPaise: l.discount_paise - offer - couponShare };
          }),
          await loadClearanceRules(ctx, data.outlet_id),
          new Date(),
        )
      : 0;
  const limitedPaise = totals.discountPaise - retail.offerTotalPaise - coupon.totalPaise - clearancePaise;
  // With a manager's approval (data.approval_id) the database checks the approved percent.
  if (!offline && limitedPaise > 0 && !data.approval_id) {
    const limit = ctx.can("sales.discount") ? Number(ctx.role.max_discount_percent) : 0;
    const given = discountPercent(limitedPaise, totals.subtotalPaise);
    if (given > limit) {
      if (retail.offersChanged) {
        return { ok: false, code: "totals_mismatch", message: "The offers have changed since this screen was opened. Refresh the catalog and try again." };
      }
      return {
        ok: false,
        code: "discount_over_limit",
        message: limit > 0 ? `Discount of ${given}% is above your limit of ${limit}%` : "You are not allowed to give discounts",
      };
    }
  }

  // A manager approved this discount for a rupee amount (POS): a bill that grew past it needs a new approval.
  if (!offline && data.approval_id && limitedPaise > 0) {
    const { data: approved } = await createAdminClient()
      .from("manager_approvals")
      .select("amount_paise, business_id, document_type")
      .eq("id", data.approval_id)
      .maybeSingle<{ amount_paise: number | null; business_id: string; document_type: string | null }>();
    const cap = approved && approved.business_id === ctx.business.id && approved.document_type === "cart" ? approved.amount_paise : null;
    const ownLimit = ctx.can("sales.discount") ? Number(ctx.role.max_discount_percent) : 0;
    if (cap !== null && cap !== undefined && limitedPaise > Number(cap) && discountPercent(limitedPaise, totals.subtotalPaise) > ownLimit) {
      return {
        ok: false,
        code: "discount_over_limit",
        message: `The discount is now ${formatINR(limitedPaise)}, more than the ${formatINR(Number(cap))} the manager approved. Ask again.`,
      };
    }
  }

  // D28: under composition, a bill that takes the year's turnover past the limit must be the first
  // tax invoice. Refused (online only) with the way out: the owner switches to regular in 2 taps.
  if (business.gst_scheme === "composition" && !offline) {
    const { data: meter } = await createAdminClient().rpc("composition_turnover_for", { p_business_id: business.id });
    const m = meter as { turnover_paise: number; limit_paise: number } | null;
    if (m && crossesCompositionLimit(Number(m.turnover_paise), Number(m.limit_paise), totals.taxablePaise)) {
      return {
        ok: false,
        code: "composition_limit",
        message: `This bill takes this year's sales past ${formatINR(Number(m.limit_paise))}, the composition limit. From this bill on you must charge GST: switch to regular GST (owner) and this same bill is saved as the first tax invoice.`,
      };
    }
  }

  const documentType = resolveDocumentType({
    scheme: plan.kind === "composition" ? "composition" : business.gst_scheme,
    lineGstRates: computedLines.map((l) => l.gstRate),
    bosForExemptOnly: business.bos_for_exempt_only,
  });

  // Rule 46: an unregistered buyer's name, address and state must be on a tax
  // invoice once the taxable value reaches the threshold (see COMPLIANCE_NOTES 6.1).
  // An offline bill has already been printed, so it is accepted and flagged instead.
  const needsRecipientDetails =
    documentType === "tax_invoice" &&
    data.supply_type === "b2c" &&
    totals.taxablePaise >= UNREGISTERED_RECIPIENT_DETAILS_THRESHOLD_PAISE &&
    !(data.customer.name && data.customer.address && (data.customer.state_code || data.delivery_state_code));
  if (needsRecipientDetails && !offline) {
    return {
      ok: false,
      code: "invalid",
      message: "For a bill of ₹50,000 or more, add the customer's name, address and state.",
    };
  }

  const admin = createAdminClient();

  // ── Tax rates come from the server, not the till ────────────────────────
  // Catalog lines must carry the product's own GST and cess rate; manual items
  // (not in the product list) must use a GST rate from the gst_rates table and a
  // known unit. An offline bill has already been printed, so a difference is
  // accepted and flagged instead of refused.
  const taxWarnings: PostWarning[] = [];
  {
    const productIds = [...new Set(data.lines.map((l) => l.product_id).filter((id): id is string => !!id))];
    const manualLines = data.lines.filter((l) => !l.product_id);
    const [productsResult, ratesResult, unitsResult] = await Promise.all([
      productIds.length && taxed
        ? admin.from("products").select("id, name, gst_rate, cess_rate, gst_slab").eq("business_id", business.id).in("id", productIds)
        : Promise.resolve({ data: [], error: null }),
      manualLines.length && taxed ? admin.from("gst_rates").select("rate, is_active") : Promise.resolve({ data: [], error: null }),
      manualLines.length ? admin.from("units").select("code") : Promise.resolve({ data: [], error: null }),
    ]);
    if (productsResult.error || ratesResult.error || unitsResult.error) {
      console.error("[postInvoice] could not load tax reference data");
      return { ok: false, code: "server_error", message: "Could not save the bill. Please try again." };
    }
    const products = new Map(
      ((productsResult.data ?? []) as Array<{ id: string; name: string; gst_rate: number; cess_rate: number; gst_slab?: string | null }>).map((p) => [p.id, p]),
    );
    const activeRates = new Set(((ratesResult.data ?? []) as Array<{ rate: number; is_active: boolean }>).filter((r) => r.is_active).map((r) => Number(r.rate)));
    const units = new Set(((unitsResult.data ?? []) as Array<{ code: string }>).map((u) => u.code));
    // GST per outlet (lib/gst/outlet.ts): restaurant service follows the outlet's rate; a shelf item
    // served at a table (meta.restaurant_service) is restaurant service.
    const outletRate = outletRestaurantRate(outlet);

    for (const [i, line] of data.lines.entries()) {
      let problem: string | null = null;
      if (!taxed) {
        // Composition and unregistered sellers charge no GST: rates on the lines do not matter.
      } else if (opts.operatorTaxedLines?.[i]) {
        // Section 9(5): the app pays the GST on this restaurant-service line.
        if (Number(line.gst_rate) !== 0 || Number(line.cess_rate) !== 0) problem = `Line ${i + 1}: the app pays the GST on this item. Reload the bill and try again.`;
      } else if (line.product_id) {
        const p = products.get(line.product_id);
        // An unknown product is reported by the database with a clearer message.
        // A clothing-slab item's rate is decided per piece and checked by verifyRetailSale; its cess still must match.
        const served = isServedLine(line.meta);
        const want = p ? expectedLineRate({ ownRate: Number(p.gst_rate), hsn: line.hsn_code, served, outletRate }) : 0;
        if (p && (((!p.gst_slab || served) && want !== Number(line.gst_rate)) || Number(p.cess_rate) !== Number(line.cess_rate))) {
          problem = served
            ? `"${p.name}" served at the table is restaurant service at ${want}% GST. Reload the bill and try again.`
            : `The GST rate of "${p.name}" has changed. Refresh the catalog and try again.`;
        }
      } else if (outletRate !== null && expectedLineRate({ ownRate: Number(line.gst_rate), hsn: line.hsn_code, served: false, outletRate }) !== Number(line.gst_rate)) {
        problem = `Line ${i + 1}: food served at ${outlet.name} is billed at ${outletRate}% GST.`;
      } else if (!activeRates.has(Number(line.gst_rate))) {
        problem = `Line ${i + 1}: ${line.gst_rate}% is not a GST rate in use. Pick one from the list.`;
      } else if (Number(line.cess_rate) !== 0) {
        problem = `Line ${i + 1}: cess cannot be added to an item that is not in the product list.`;
      }
      if (!line.product_id && !units.has(line.unit_code)) {
        problem ??= `Line ${i + 1}: unknown unit ${line.unit_code}.`;
      }
      if (problem) {
        if (!offline) return { ok: false, code: line.product_id ? "totals_mismatch" : "invalid", message: problem };
        taxWarnings.push({ code: "tax_rate_mismatch", message: problem });
      }
    }
  }

  // ── Registered POS device: verify its secret, then let it use its own series ──
  let deviceId: string | null = null;
  if (data.device) {
    const { data: device } = await admin
      .from("pos_devices")
      .select("id, business_id, outlet_id, device_key_hash, is_active")
      .eq("id", data.device.id)
      .maybeSingle();
    if (
      !device ||
      device.business_id !== business.id ||
      device.outlet_id !== outlet.id ||
      !safeEqualHex(hashDeviceKey(data.device.key), device.device_key_hash as string)
    ) {
      return { ok: false, code: "device_invalid", message: "This POS device is not registered for this outlet. Register it again in Settings → POS devices." };
    }
    if (!device.is_active) {
      return { ok: false, code: "device_invalid", message: "This POS device has been deactivated" };
    }
    if (!data.invoice_number) {
      return { ok: false, code: "number_invalid", message: "The device did not send a bill number" };
    }
    deviceId = device.id as string;
  } else if (offline) {
    return { ok: false, code: "device_invalid", message: "Offline bills can only come from a registered POS device" };
  }

  // The coupon check (wave 3) may make the coupon keys exact or drop them; the composition plan adds its own keys.
  const billMeta = planMeta(coupon.meta, plan, { number: data.invoice_number ?? null, deviceId: data.device?.id ?? null });
  const payload = {
    business_id: business.id,
    outlet_id: outlet.id,
    client_uuid: data.client_uuid,
    source,
    device_id: renumber ? null : deviceId,
    invoice_number: deviceId && !renumber ? data.invoice_number : null,
    invoice_date: offline ? (data.invoice_date ?? istDateString()) : null,
    document_type: documentType,
    supply_type: data.supply_type,
    customer_id: data.customer_id,
    customer: data.customer,
    place_of_supply_state: placeOfSupply.stateCode,
    pos_override_reason: data.place_of_supply_override?.reason ?? null,
    is_inter_state: interState,
    reverse_charge: false,
    subtotal_paise: totals.subtotalPaise,
    discount_paise: totals.discountPaise,
    taxable_paise: totals.taxablePaise,
    cgst_paise: totals.cgstPaise,
    sgst_paise: totals.sgstPaise,
    igst_paise: totals.igstPaise,
    cess_paise: totals.cessPaise,
    round_off_paise: totals.roundOffPaise,
    total_paise: totals.totalPaise,
    amount_in_words: amountInWords(totals.totalPaise),
    // 32 random bytes: unguessable link for /i/{token}.
    public_token: randomBytes(32).toString("base64url"),
    notes: data.notes,
    items: data.lines.map((line, i) => {
      const c = computedLines[i];
      return {
        product_id: line.product_id,
        description: line.description,
        // A shelf item served at a table is restaurant service on the bill (D01: the same Coke two ways).
        hsn_code: isServedLine(line.meta) ? RESTAURANT_SERVICE_SAC : line.hsn_code,
        quantity: line.quantity,
        unit_code: line.unit_code,
        unit_price_paise: line.unit_price_paise,
        ...(line.unit_price_exact_paise != null ? { unit_price_exact_paise: line.unit_price_exact_paise } : {}),
        price_includes_tax: carveOut || line.price_includes_tax,
        discount_paise: c.discountPaise,
        taxable_paise: c.taxablePaise,
        gst_rate: c.gstRate,
        cess_rate: c.cessRate,
        cgst_paise: c.cgstPaise,
        sgst_paise: c.sgstPaise,
        igst_paise: c.igstPaise,
        cess_paise: c.cessPaise,
        total_paise: c.totalPaise,
        // A listed coupon's share counts like an offer (outside the cashier's limit in post_sales_invoice).
        offer_discount_paise: Math.min((retail.offerPaise[i] ?? 0) + (coupon.perLine[i] ?? 0), c.discountPaise),
        // Specialist trades (lib/trade): pieces by serial, second-hand margin-scheme lines.
        ...(line.serials?.length ? { serials: line.serials } : {}),
        ...(line.margin ? { margin: line.margin } : {}),
        // Wave-2 seam: copied to sales_invoice_items.meta (see 20261221000000_invoice_meta_seam.sql).
        ...(line.meta ? { meta: line.meta } : {}),
      };
    }),
    offers: retail.offers,
    payments: data.payments.map((p) => ({
      mode: p.mode,
      amount_paise: p.amount_paise,
      reference: p.reference,
      ...(p.details ? { details: p.details } : {}),
    })),
    notify: data.notify,
    whatsapp_opt_in: data.whatsapp_opt_in,
    ...(billMeta ? { meta: billMeta } : {}),
  };

  // post_sales_invoice_trade wraps post_sales_invoice (same payload) and, in the same transaction,
  // records serial numbers, second-hand margin lines and exchange / finance / bank-offer details.
  // With a manager's approval: post_sales_invoice_approved checks it, then goes through the same
  // wrapper. An offline bill is already printed: accepted (and flagged) without the approval.
  // The one-screen exchange posts through its own function (opts.rpc).
  const body = { ...payload, ...opts.extra };
  const { data: result, error } = opts.rpc
    ? await admin.rpc(opts.rpc, { p_actor: ctx.user.id, p: body })
    : data.approval_id && !offline
      ? await admin.rpc("post_sales_invoice_approved", { p_actor: ctx.user.id, p: body, p_approval_id: data.approval_id })
      : await admin.rpc("post_sales_invoice_trade", { p_actor: ctx.user.id, p: body });
  if (error) {
    const code = HINT_CODES[error.hint ?? ""] ?? (error.code === "42501" ? "forbidden" : error.code === "P0001" ? "invalid" : "server_error");
    if (code === "server_error") {
      console.error("[post_sales_invoice]", error.code, error.message);
      // A unique violation here means two requests raced for the same number or client_uuid.
      if (error.code === "23505") {
        return { ok: false, code: "number_conflict", message: "That bill number was just used. Please try again." };
      }
      return { ok: false, code, message: "Could not save the bill. Please try again." };
    }
    return { ok: false, code, message: error.message };
  }

  const r = result as { invoice_id: string; invoice_number: string; public_token: string; duplicate: boolean; warnings: PostWarning[] };
  const switched = planWarning(plan, data.invoice_number ?? null);
  const warnings = [...(r.warnings ?? []), ...(r.duplicate ? [] : [...taxWarnings, ...retailWarnings, ...(switched ? [switched] : [])])];
  if (needsRecipientDetails && !r.duplicate) {
    warnings.push({
      code: "recipient_details_missing",
      message: "This bill is ₹50,000 or more but has no customer name, address and state.",
    });
  }
  return {
    ok: true,
    invoiceId: r.invoice_id,
    invoiceNumber: r.invoice_number,
    publicToken: r.public_token,
    duplicate: r.duplicate,
    warnings,
  };
}
