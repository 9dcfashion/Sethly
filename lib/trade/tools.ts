/** Which specialist-trade tools a business has turned on (businesses.trade_tools). */

export const TRADE_TOOLS = [
  { key: "serials", label: "Serial / IMEI numbers", hint: "Ask for the serial at billing, print it on the bill, find who bought a piece, swap a faulty one." },
  { key: "exchange", label: "Old item in exchange", hint: "Take an old TV or phone as part payment. It goes into stock as a second-hand piece." },
  { key: "finance", label: "Finance (EMI) and bank offers", hint: "The finance company's or the bank's share of a bill is owed to you until they pay." },
  { key: "vouchers", label: "Gift vouchers", hint: "Sell vouchers (no GST on them) and take them as payment on any bill." },
  { key: "kits", label: "Kits and hampers", hint: "One product made of others: selling it takes each item out of stock." },
  { key: "used_goods", label: "Second-hand sales (margin scheme)", hint: "Resell old items with GST only on your margin." },
  { key: "jewellery", label: "Jewellery", hint: "Price by weight and today's gold rate, making charges at 3 %, old gold in exchange." },
] as const;

export type TradeTool = (typeof TRADE_TOOLS)[number]["key"];

export function tradeToolsOf(business: object | null | undefined): TradeTool[] {
  const raw = (business as { trade_tools?: unknown } | null | undefined)?.trade_tools;
  const known = new Set<string>(TRADE_TOOLS.map((t) => t.key));
  return Array.isArray(raw) ? (raw.filter((t) => typeof t === "string" && known.has(t)) as TradeTool[]) : [];
}

export function hasTool(tools: readonly string[] | undefined, tool: TradeTool): boolean {
  return !!tools?.includes(tool);
}
