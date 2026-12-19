/**
 * The offer engine. Pure: the POS runs it on every cart change, the server runs
 * it again before posting, and the tests run it with fixed dates.
 *
 * Every offer becomes a price reduction spread over the lines that earned it
 * (never a separate "free" line), so each line carries the value actually
 * charged: GST is worked out on that value, and a return later credits exactly
 * what the customer paid for the item (Circular 92/11/2019).
 *
 * Order, so the result never depends on how the cart was built:
 *  1. combos (fixed price for a set), 2. buy X get Y,
 *  3. one unit of each "spend ₹X, get item at ₹Y" reward is set aside,
 *  4. % off items and categories (one % per unit, the best one),
 *  5. "spend ₹X, get item at ₹Y" against the rest of the bill after 1–4,
 *  6. "spend ₹X, get ₹/% off the bill" (the best one) against everything after 1–5.
 * A unit used by a combo or a buy-get offer gets no other item offer.
 */
import { Decimal, allocateProportionally, roundPaise } from "@/lib/money";
import type { Offer, OfferApplication, OfferHint, OfferKind, OfferLine, OfferResult } from "./types";

const KIND_ORDER: Record<OfferKind, number> = { combo: 0, buy_get: 1, bill_item: 2, percent: 3, bill_discount: 4 };

const rupees = (paise: number) =>
  `₹${new Decimal(paise).dividedBy(100).toNumber().toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

/** True when the offer runs on `today` (IST, YYYY-MM-DD) at this outlet. */
export function isOfferLive(offer: Offer, today: string, outletId: string | null): boolean {
  if (offer.startsOn && today < offer.startsOn) return false;
  if (offer.endsOn && today > offer.endsOn) return false;
  if (offer.outletIds.length > 0 && (!outletId || !offer.outletIds.includes(outletId))) return false;
  return true;
}

/** Offers in the order the engine applies them (kind, then name, then id). */
export function sortOffers(offers: Offer[]): Offer[] {
  return [...offers].sort(
    (a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  );
}

function wholeUnits(line: OfferLine): number {
  if (!line.productId || line.isPack) return 0;
  const q = new Decimal(line.quantity);
  return q.isInteger() && q.greaterThan(0) ? q.toNumber() : 0;
}

function grossOf(line: OfferLine): number {
  return roundPaise(new Decimal(line.quantity).times(line.unitPricePaise));
}

function inScope(offer: Offer, line: OfferLine): boolean {
  if (!line.productId) return false;
  if (offer.productIds.length === 0 && offer.categoryIds.length === 0) return true;
  return (
    offer.productIds.includes(line.productId) ||
    (!!line.styleId && offer.productIds.includes(line.styleId)) ||
    (!!line.categoryId && offer.categoryIds.includes(line.categoryId))
  );
}

/** A combo item: the product itself, or any size of a style. */
function matches(line: OfferLine, productId: string): boolean {
  return line.productId === productId || (!!line.styleId && line.styleId === productId);
}

/** Count of positions t in [0, n) that are a "get" unit in groups of (buy + get), buy first. */
function getPositions(n: number, buy: number, get: number): number {
  const size = buy + get;
  return Math.floor(n / size) * get + Math.max(0, (n % size) - buy);
}

export function evaluateOffers(
  lines: OfferLine[],
  allOffers: Offer[],
  opts: { today: string; outletId: string | null },
): OfferResult {
  const offers = sortOffers(allOffers.filter((o) => isOfferLive(o, opts.today, opts.outletId)));
  const remaining = lines.map(wholeUnits);
  /** Units of each line used by a combo or buy-get (no other item offer on them). */
  const used = lines.map(() => 0);
  const discount = lines.map(() => 0);
  const gross = lines.map(grossOf);
  const apps = new Map<string, OfferApplication>();
  const hints: OfferHint[] = [];

  const give = (offer: Offer, i: number, paise: number) => {
    if (paise <= 0) return;
    const room = gross[i] - discount[i];
    const amount = Math.min(paise, Math.max(room, 0));
    if (amount <= 0) return;
    discount[i] += amount;
    const id = `${offer.id}|${lines[i].key}`;
    const prev = apps.get(id);
    if (prev) prev.discountPaise += amount;
    else
      apps.set(id, {
        offerId: offer.id,
        name: offer.name,
        kind: offer.kind,
        lineKey: lines[i].key,
        discountPaise: amount,
        fundedBy: offer.fundedBy,
        vendorId: offer.vendorId ?? null,
      });
  };

  /** Spread `total` over lines in proportion to `weights` (index → paise). */
  const spread = (offer: Offer, total: number, weights: Map<number, number>) => {
    const idx = [...weights.keys()];
    const shares = allocateProportionally(total, idx.map((i) => weights.get(i) ?? 0));
    idx.forEach((i, n) => give(offer, i, shares[n]));
  };

  // ── 1. Combos ─────────────────────────────────────────────────────────────
  for (const offer of offers) {
    if (offer.kind !== "combo" || offer.comboPricePaise == null || !offer.comboItems?.length) continue;
    const need = new Map<string, number>();
    for (const item of offer.comboItems) {
      const q = Math.floor(Number(item.quantity));
      if (item.productId && q > 0) need.set(item.productId, (need.get(item.productId) ?? 0) + q);
    }
    if (need.size === 0) continue;
    let sets = Infinity;
    for (const [pid, q] of need) {
      const have = lines.reduce((sum, l, i) => sum + (matches(l, pid) ? remaining[i] : 0), 0);
      sets = Math.min(sets, Math.floor(have / q));
    }
    if (!Number.isFinite(sets) || sets <= 0) continue;

    const take = lines.map(() => 0);
    for (const [pid, q] of need) {
      let left = sets * q;
      lines.forEach((l, i) => {
        if (left > 0 && matches(l, pid)) {
          const t = Math.min(remaining[i], left);
          take[i] += t;
          left -= t;
        }
      });
    }
    const weights = new Map<number, number>();
    take.forEach((t, i) => {
      if (t > 0) weights.set(i, roundPaise(new Decimal(t).times(lines[i].unitPricePaise)));
    });
    const separate = [...weights.values()].reduce((a, b) => a + b, 0);
    const saving = separate - sets * offer.comboPricePaise;
    if (saving <= 0) continue;
    take.forEach((t, i) => {
      remaining[i] -= t;
      used[i] += t;
    });
    spread(offer, saving, weights);
  }

  // ── 2. Buy X get Y ────────────────────────────────────────────────────────
  for (const offer of offers) {
    if (offer.kind !== "buy_get") continue;
    const buy = Math.floor(Number(offer.buyQty));
    const get = Math.floor(Number(offer.getQty));
    const pct = Number(offer.getPercent ?? 100);
    if (!(buy >= 1 && get >= 1 && pct > 0 && pct <= 100)) continue;

    const eligible = lines.map((l, i) => i).filter((i) => remaining[i] > 0 && inScope(offer, lines[i]));
    const pools: number[][] = [];
    if (offer.freeItem === "same") {
      const byProduct = new Map<string, number[]>();
      for (const i of eligible) {
        const pid = lines[i].productId as string;
        byProduct.set(pid, [...(byProduct.get(pid) ?? []), i]);
      }
      pools.push(...byProduct.values());
    } else {
      pools.push(eligible);
    }

    for (const pool of pools) {
      // Dearest first; the cheapest unit of each group is the one that is free.
      const runs = [...pool].sort((a, b) => lines[b].unitPricePaise - lines[a].unitPricePaise || a - b);
      const total = runs.reduce((sum, i) => sum + remaining[i], 0);
      const groups = Math.floor(total / (buy + get));
      if (groups === 0) continue;
      const consumedTotal = groups * (buy + get);
      let pos = 0;
      let off = new Decimal(0);
      const weights = new Map<number, number>();
      for (const i of runs) {
        const count = remaining[i];
        const start = Math.min(pos, consumedTotal);
        const end = Math.min(pos + count, consumedTotal);
        pos += count;
        const consumed = end - start;
        if (consumed <= 0) continue;
        const free = getPositions(end, buy, get) - getPositions(start, buy, get);
        off = off.plus(new Decimal(free).times(lines[i].unitPricePaise).times(pct).dividedBy(100));
        weights.set(i, roundPaise(new Decimal(consumed).times(lines[i].unitPricePaise)));
        remaining[i] -= consumed;
        used[i] += consumed;
      }
      spread(offer, roundPaise(off), weights);
    }
  }

  // ── 3. Set aside one unit for each "spend ₹X, get item at ₹Y" reward ─────
  const reserved = new Map<string, number>(); // offer id → line index
  for (const offer of offers) {
    if (offer.kind !== "bill_item" || !offer.rewardProductId || offer.rewardPricePaise == null) continue;
    const i = lines.findIndex(
      (l, n) => l.productId === offer.rewardProductId && remaining[n] >= 1 && l.unitPricePaise > (offer.rewardPricePaise ?? 0),
    );
    if (i < 0) continue;
    reserved.set(offer.id, i);
    remaining[i] -= 1;
  }

  // ── 4. % off items (computed on what is left; recomputed after step 5) ───
  const percentOffers = offers.filter((o) => o.kind === "percent" && Number(o.percent) > 0);
  const bestPercent = (i: number): Offer | null => {
    let best: Offer | null = null;
    for (const o of percentOffers) {
      if (inScope(o, lines[i]) && (!best || Number(o.percent) > Number(best.percent))) best = o;
    }
    return best;
  };
  const percentQty = (i: number, extra: number): Decimal => {
    const l = lines[i];
    if (!l.productId) return new Decimal(0);
    // Whole-unit lines: what no combo / buy-get / reward took. Weighed and pack lines: the whole line.
    return wholeUnits(l) > 0 ? new Decimal(remaining[i] + extra) : used[i] > 0 ? new Decimal(0) : new Decimal(l.quantity);
  };
  const percentAmount = (i: number, offer: Offer, extra: number) =>
    roundPaise(percentQty(i, extra).times(lines[i].unitPricePaise).times(Number(offer.percent)).dividedBy(100));

  // A provisional pass, only for the bill total the threshold offers look at.
  const provisional = lines.map((_, i) => {
    const o = bestPercent(i);
    return o ? Math.min(percentAmount(i, o, 0), gross[i] - discount[i]) : 0;
  });

  // ── 5. "Spend ₹X, get item at ₹Y" ─────────────────────────────────────────
  const reservedValue = [...reserved.values()].reduce((sum, i) => sum + lines[i].unitPricePaise, 0);
  const restOfBill = lines.reduce((sum, _, i) => sum + gross[i] - discount[i] - provisional[i], 0) - reservedValue;
  const released = lines.map(() => 0);
  for (const offer of offers) {
    if (offer.kind !== "bill_item" || offer.rewardPricePaise == null) continue;
    const min = offer.minBillPaise ?? 0;
    const i = reserved.get(offer.id);
    if (i === undefined) {
      const inCart = lines.some((l) => l.productId === offer.rewardProductId);
      if (!inCart && restOfBill >= min) {
        hints.push({ offerId: offer.id, tone: "on", message: `${offer.name}: this bill qualifies. Add the item to give it.` });
      }
      continue;
    }
    if (restOfBill >= min) {
      give(offer, i, lines[i].unitPricePaise - offer.rewardPricePaise);
    } else {
      released[i] += 1;
      hints.push({
        offerId: offer.id,
        tone: "near",
        message: `${offer.name}: add ${rupees(min - restOfBill)} more to get it.`,
      });
    }
  }

  // ── 4 (final). % off on every unit not used by another offer ─────────────
  lines.forEach((_, i) => {
    const o = bestPercent(i);
    if (o) give(o, i, percentAmount(i, o, released[i]));
  });

  // ── 6. "Spend ₹X, get ₹/% off the bill": the best one only ───────────────
  const net = lines.map((_, i) => gross[i] - discount[i]);
  const billNet = net.reduce((a, b) => a + b, 0);
  let bestBill: { offer: Offer; amount: number } | null = null;
  for (const offer of offers) {
    if (offer.kind !== "bill_discount") continue;
    const min = offer.minBillPaise ?? 0;
    const amount = Math.min(
      offer.discountPaise && offer.discountPaise > 0
        ? offer.discountPaise
        : roundPaise(new Decimal(billNet).times(Number(offer.percent ?? 0)).dividedBy(100)),
      billNet,
    );
    if (amount <= 0) continue;
    if (billNet < min) {
      if (billNet > 0 && billNet * 5 >= min * 4) {
        hints.push({ offerId: offer.id, tone: "near", message: `${offer.name}: add ${rupees(min - billNet)} more to get it.` });
      }
      continue;
    }
    if (!bestBill || amount > bestBill.amount) bestBill = { offer, amount };
  }
  if (bestBill) {
    const weights = new Map<number, number>();
    net.forEach((n, i) => {
      if (n > 0) weights.set(i, n);
    });
    spread(bestBill.offer, bestBill.amount, weights);
  }

  const perLine: Record<string, number> = {};
  lines.forEach((l, i) => {
    perLine[l.key] = (perLine[l.key] ?? 0) + discount[i];
  });
  return { perLine, applications: [...apps.values()], hints };
}
