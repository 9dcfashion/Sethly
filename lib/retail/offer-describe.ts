/**
 * Offers in plain words, for the offers list, the form preview and the report.
 * Pure (no server or browser code). The wording follows what the engine in
 * ./offers.ts really does, so the owner reads what the till will do.
 */
import { Decimal } from "@/lib/money";
import type { Offer } from "./types";

export interface OfferLookup {
  products: ReadonlyMap<string, { name: string; pricePaise: number }>;
  categories: ReadonlyMap<string, { name: string; parentId: string | null }>;
}

/** Whole rupees without decimals ("₹1,000"), paise only when there are some ("₹1.50"). */
export function rupeesShort(paise: number): string {
  const value = new Decimal(paise).dividedBy(100).toNumber();
  return `₹${value.toLocaleString("en-IN", { minimumFractionDigits: Number.isInteger(value) ? 0 : 2, maximumFractionDigits: 2 })}`;
}

const pct = (n: number | null | undefined) => `${Number(n ?? 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}%`;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-12-20" → "20 Dec" (with the year when it is not this year's). */
export function shortDate(date: string, today: string): string {
  const [y, m, d] = date.split("-");
  const label = `${Number(d)} ${MONTHS[Number(m) - 1] ?? m}`;
  return y === today.slice(0, 4) ? label : `${label} ${y}`;
}

/**
 * Names of the items and categories an offer covers. A sub-category whose
 * parent is also chosen is left out (the parent already says it).
 */
export function scopeNames(offer: Pick<Offer, "productIds" | "categoryIds">, lookup: OfferLookup): string[] {
  const chosen = new Set(offer.categoryIds);
  const names: string[] = [];
  let missing = 0;
  for (const id of offer.categoryIds) {
    const c = lookup.categories.get(id);
    if (!c) missing += 1;
    else if (!c.parentId || !chosen.has(c.parentId)) names.push(c.name);
  }
  for (const id of offer.productIds) {
    const p = lookup.products.get(id);
    if (p) names.push(p.name);
    else missing += 1;
  }
  if (missing > 0) names.push(missing === 1 ? "1 removed item" : `${missing} removed items`);
  return names;
}

/** "T-shirts, Kurtas" or "T-shirts, Kurtas, Jeans +2 more". Empty → "every item". */
export function listNames(names: string[], max = 3): string {
  if (names.length === 0) return "every item";
  if (names.length <= max) return names.join(", ");
  return `${names.slice(0, max).join(", ")} +${names.length - max} more`;
}

function productName(id: string | null | undefined, lookup: OfferLookup): string {
  return (id && lookup.products.get(id)?.name) || "the item";
}

/** "1 Coke + 2 Bhujia". */
export function comboItemsLabel(offer: Pick<Offer, "comboItems">, lookup: OfferLookup): string {
  return (offer.comboItems ?? []).map((c) => `${c.quantity} ${productName(c.productId, lookup)}`).join(" + ");
}

/** The items' own prices added up, the combo price and the saving. Null when an item is not known. */
export function comboTotals(
  offer: Pick<Offer, "comboItems" | "comboPricePaise">,
  lookup: OfferLookup,
): { separatePaise: number; comboPaise: number; savingPaise: number } | null {
  const items = offer.comboItems ?? [];
  if (items.length === 0) return null;
  let separate = 0;
  for (const item of items) {
    const p = lookup.products.get(item.productId);
    if (!p) return null;
    separate += p.pricePaise * Math.max(0, Math.floor(Number(item.quantity) || 0));
  }
  const combo = Number(offer.comboPricePaise ?? 0);
  return { separatePaise: separate, comboPaise: combo, savingPaise: separate - combo };
}

function buyGetHead(offer: Offer): string {
  const buy = Number(offer.buyQty ?? 0);
  const get = Number(offer.getQty ?? 0);
  const percent = Number(offer.getPercent ?? 100);
  const how = percent >= 100 ? "free" : `at ${pct(percent)} off`;
  if (offer.freeItem === "same") return `Buy ${buy}, get ${get} more ${how}`;
  return `Buy ${buy}, get the cheapest ${get} ${how}`;
}

/** One short line for lists: "Buy 2, get the cheapest 1 free · T-shirts, Kurtas". */
export function offerSummary(offer: Offer, lookup: OfferLookup): string {
  const scope = listNames(scopeNames(offer, lookup));
  switch (offer.kind) {
    case "buy_get":
      return `${buyGetHead(offer)} · ${scope}`;
    case "combo":
      return `${comboItemsLabel(offer, lookup) || "Combo"} for ${rupeesShort(Number(offer.comboPricePaise ?? 0))}`;
    case "percent":
      return scope === "every item" ? `${pct(offer.percent)} off every item` : `${pct(offer.percent)} off · ${scope}`;
    case "bill_item": {
      const price = Number(offer.rewardPricePaise ?? 0);
      const reward = `${productName(offer.rewardProductId, lookup)} ${price > 0 ? `for ${rupeesShort(price)}` : "free"}`;
      return Number(offer.minBillPaise ?? 0) > 0 ? `Spend ${rupeesShort(Number(offer.minBillPaise))}, get ${reward}` : `${reward} on every bill`;
    }
    case "bill_discount": {
      const off = offer.discountPaise ? `${rupeesShort(offer.discountPaise)} off` : `${pct(offer.percent)} off the bill`;
      return Number(offer.minBillPaise ?? 0) > 0 ? `Spend ${rupeesShort(Number(offer.minBillPaise))}, get ${off}` : `${off} on every bill`;
    }
    default:
      return offer.name;
  }
}

/** A name to start with, so the owner does not have to type one: "Buy 2 Get 1 free". */
export function suggestName(offer: Offer, lookup: OfferLookup): string {
  let name: string;
  switch (offer.kind) {
    case "buy_get": {
      const percent = Number(offer.getPercent ?? 100);
      name = `Buy ${offer.buyQty ?? ""} Get ${offer.getQty ?? ""} ${percent >= 100 ? "free" : `at ${pct(percent)} off`}`;
      break;
    }
    case "combo":
      name = offer.comboPricePaise ? `Combo ${rupeesShort(offer.comboPricePaise)}` : "Combo";
      break;
    case "percent": {
      const names = scopeNames(offer, lookup);
      name = `${pct(offer.percent)} off${names.length === 1 ? ` ${names[0]}` : names.length === 0 ? " everything" : ""}`;
      break;
    }
    case "bill_item": {
      const price = Number(offer.rewardPricePaise ?? 0);
      const reward = offer.rewardProductId ? productName(offer.rewardProductId, lookup) : "item";
      name = `Spend ${rupeesShort(Number(offer.minBillPaise ?? 0))} get ${reward} ${price > 0 ? `for ${rupeesShort(price)}` : "free"}`;
      break;
    }
    case "bill_discount":
      name = `Spend ${rupeesShort(Number(offer.minBillPaise ?? 0))} get ${offer.discountPaise ? rupeesShort(offer.discountPaise) : pct(offer.percent)} off`;
      break;
    default:
      name = "Offer";
  }
  name = name.replace(/\s+/g, " ").trim();
  return name.length > 80 ? `${name.slice(0, 79)}…` : name;
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/** What the customer gets, in a sentence or two (the form preview). */
export function offerSentence(offer: Offer, lookup: OfferLookup): string {
  const names = scopeNames(offer, lookup);
  const scope = names.length ? ` (${listNames(names, 4)})` : "";
  switch (offer.kind) {
    case "buy_get": {
      const buy = Number(offer.buyQty ?? 0);
      const get = Number(offer.getQty ?? 0);
      if (!(buy >= 1 && get >= 1)) return "Enter how many they buy and how many they get.";
      const n = buy + get;
      const percent = Number(offer.getPercent ?? 100);
      const free = percent >= 100;
      const group = offer.freeItem === "same" ? `${n} of the same item${scope}` : names.length ? `any ${n} items${scope}` : `any ${n} items`;
      const head = free
        ? `Customers who buy ${group} pay for ${buy}.`
        : `Customers who buy ${group} get ${get} of them at ${pct(percent)} off.`;
      const which =
        offer.freeItem === "same"
          ? ""
          : free
            ? ` The free ${plural(get, "one is", `${get} are`)} the cheapest.`
            : ` The discount goes on the cheapest ${plural(get, "one", get + "")}.`;
      return `${head}${which} ${2 * n} items get ${2 * get} ${free ? "free" : "at the discount"}, and so on.`;
    }
    case "combo": {
      const items = comboItemsLabel(offer, lookup);
      if (!items) return "Add the items that make up the combo.";
      const price = Number(offer.comboPricePaise ?? 0);
      const totals = comboTotals(offer, lookup);
      if (totals && totals.savingPaise > 0 && price > 0) {
        return `Customers who buy ${items} pay ${rupeesShort(price)} for the set instead of ${rupeesShort(totals.separatePaise)}, saving ${rupeesShort(totals.savingPaise)}.`;
      }
      return price > 0 ? `Customers who buy ${items} pay ${rupeesShort(price)} for the set.` : `Customers who buy ${items} pay one price for the set.`;
    }
    case "percent": {
      if (!offer.percent) return "Enter the % off.";
      return names.length
        ? `Customers get ${pct(offer.percent)} off ${listNames(names, 4)}.`
        : `Customers get ${pct(offer.percent)} off every item in your list.`;
    }
    case "bill_item": {
      const reward = productName(offer.rewardProductId, lookup);
      const price = Number(offer.rewardPricePaise ?? 0);
      const gets = `one ${reward} ${price > 0 ? `for only ${rupeesShort(price)}` : "free"}`;
      const min = Number(offer.minBillPaise ?? 0);
      const head = min > 0 ? `When the rest of the bill is ${rupeesShort(min)} or more, the customer gets ${gets}.` : `Every bill can get ${gets}.`;
      return `${head} Add it to the bill and the price drops by itself.`;
    }
    case "bill_discount": {
      const off = offer.discountPaise ? `${rupeesShort(offer.discountPaise)} off` : offer.percent ? `${pct(offer.percent)} off the whole bill` : "";
      if (!off) return "Enter the amount off or the % off.";
      const min = Number(offer.minBillPaise ?? 0);
      return min > 0 ? `When the bill is ${rupeesShort(min)} or more, the customer gets ${off}.` : `Every bill gets ${off}.`;
    }
    default:
      return "";
  }
}

export type OfferState = "running" | "later" | "ended" | "off";

/** Running now, starting later, or over (ended / switched off). Dates are IST, inclusive. */
export function offerState(offer: { isActive: boolean; startsOn: string | null; endsOn: string | null }, today: string): OfferState {
  if (!offer.isActive) return "off";
  if (offer.endsOn && offer.endsOn < today) return "ended";
  if (offer.startsOn && offer.startsOn > today) return "later";
  return "running";
}

/** "20 Dec to 31 Dec", "From 20 Dec", "Till 31 Dec", "Ended 31 Dec", "No end date". */
export function offerWhen(offer: { startsOn: string | null; endsOn: string | null }, today: string): string {
  const { startsOn: s, endsOn: e } = offer;
  if (e && e < today) return `Ended ${shortDate(e, today)}`;
  if (s && e) return s === e ? `Only on ${shortDate(s, today)}` : `${shortDate(s, today)} to ${shortDate(e, today)}`;
  if (e) return `Till ${shortDate(e, today)}`;
  if (s && s > today) return `From ${shortDate(s, today)}, no end date`;
  return "No end date";
}
