/**
 * The server's re-check of the retail parts of a bill (pure; lib/retail/verify.ts
 * loads the data). The till already worked these out; the server never takes
 * its word for them:
 *  - offers: run the same engine on the posted lines with the offers in the
 *    database. A line's offer share counts as an offer (outside the cashier's
 *    discount limit) only up to what the server works out itself;
 *  - the clothing slab: the GST rate of a slab line must be the one its
 *    charged value per piece gives;
 *  - a style (the size grid) is never billed itself.
 */
import { evaluateOffers } from "./offers";
import { slabNotes } from "./pricing";
import type { Offer, OfferApplication, OfferLine } from "./types";

export interface CheckLine {
  product_id: string | null;
  description: string;
  quantity: string | number;
  unit_code: string;
  unit_price_paise: number;
  price_includes_tax: boolean;
  discount_paise: number;
  gst_rate: number | string;
  offer_discount_paise?: number;
}

export interface CheckProduct {
  id: string;
  name: string;
  unit_code: string;
  category_id: string | null;
  gst_slab: string | null;
  is_style: boolean;
  /** Set on a size of a style (or of a dish): an offer on the parent covers it. */
  variant_of?: string | null;
}

export interface RetailCheck {
  /** Offer share per line that the server agrees with (what the bill stores as offer_discount_paise). */
  offerPaise: number[];
  offerTotalPaise: number;
  /** Offer shares to record, with 1-based line numbers. */
  offers: Array<{
    line_no: number;
    offer_id: string | null;
    name: string;
    kind: OfferApplication["kind"];
    discount_paise: number;
    funded_by: "shop" | "supplier";
    vendor_id: string | null;
  }>;
  /** The till claimed offers the server does not see (offers changed since the screen was opened). */
  offersChanged: boolean;
  /** Things that stop the bill (slab rate, a style billed). */
  problems: string[];
}

export function checkRetailSale(args: {
  lines: CheckLine[];
  billDiscountPaise: number;
  products: Map<string, CheckProduct>;
  offers: Offer[];
  today: string;
  outletId: string;
  chargeTax: boolean;
}): RetailCheck {
  const { lines, products } = args;
  const offerLines: OfferLine[] = lines.map((l, i) => {
    const p = l.product_id ? products.get(l.product_id) : undefined;
    return {
      key: String(i),
      productId: p ? p.id : null,
      categoryId: p?.category_id ?? null,
      styleId: p?.variant_of ?? null,
      isPack: !!p && l.unit_code !== p.unit_code,
      quantity: String(l.quantity),
      unitPricePaise: l.unit_price_paise,
    };
  });
  const expected = args.offers.length
    ? evaluateOffers(offerLines, args.offers, { today: args.today, outletId: args.outletId })
    : { perLine: {} as Record<string, number>, applications: [] as OfferApplication[] };

  let offersChanged = false;
  const offerPaise = lines.map((l, i) => {
    const claimed = Math.max(l.offer_discount_paise ?? 0, 0);
    const server = expected.perLine[String(i)] ?? 0;
    // Only a till that claimed an offer the server does not give is out of date (a missed offer is just not given).
    if (claimed > 0 && claimed !== server) offersChanged = true;
    // Agreed in full, or nothing: a partial share would not match its recorded offers.
    return claimed >= server && server <= l.discount_paise ? server : 0;
  });
  const offers = expected.applications
    .filter((a) => offerPaise[Number(a.lineKey)] > 0)
    .map((a) => ({
      line_no: Number(a.lineKey) + 1,
      offer_id: a.offerId,
      name: a.name,
      kind: a.kind,
      discount_paise: a.discountPaise,
      funded_by: a.fundedBy,
      vendor_id: a.vendorId,
    }));

  const problems: string[] = [];
  lines.forEach((l, i) => {
    const p = l.product_id ? products.get(l.product_id) : undefined;
    if (p?.is_style) problems.push(`Line ${i + 1}: pick a size or colour of "${p.name}".`);
  });

  if (args.chargeTax && lines.some((l) => l.product_id && products.get(l.product_id)?.gst_slab)) {
    const notes = slabNotes(
      lines.map((l) => ({
        quantity: String(l.quantity),
        unitPricePaise: l.unit_price_paise,
        discount: { kind: "amount", paise: l.discount_paise },
        offerDiscountPaise: 0,
        priceIncludesTax: l.price_includes_tax,
        gstSlab: (l.product_id && products.get(l.product_id)?.gst_slab === "apparel" ? "apparel" : null) as "apparel" | null,
      })),
      { kind: "amount", paise: args.billDiscountPaise },
    );
    notes.forEach((note, i) => {
      if (note && Number(lines[i].gst_rate) !== note.rate) {
        problems.push(
          `Line ${i + 1}: "${lines[i].description}" must be ${note.rate}% GST at this price. Refresh the bill and try again.`,
        );
      }
    });
  }

  return {
    offerPaise,
    offerTotalPaise: offerPaise.reduce((a, b) => a + b, 0),
    offers,
    offersChanged,
    problems,
  };
}
