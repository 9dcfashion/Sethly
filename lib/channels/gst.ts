/**
 * Section 9(5) of the CGST Act (notification 17/2021-CT(Rate)): restaurant
 * service supplied through an e-commerce operator (Swiggy, Zomato, ONDC
 * buyer apps) is taxed in the operator's hands. The restaurant's own record
 * of the order carries no GST on the food and says who pays it. Packed
 * goods sold on the same order are not under 9(5): they keep their GST.
 *
 * The bill lines are built by computeOrderBill (lib/restaurant/bill.ts,
 * option taxByOperator); the database marks them (migration 20261219090000).
 */

/** The line printed on the check and the bill of an app order. */
export function operatorTaxNote(channel: { name: string | null; operatorName?: string | null; operatorGstin?: string | null }): string {
  const who = channel.operatorName?.trim() || channel.name?.trim() || "the app";
  const gstin = channel.operatorGstin?.trim();
  return `GST on food is paid by ${who}${gstin ? ` (GSTIN ${gstin})` : ""} under section 9(5) of the CGST Act.`;
}

/** The invoice note of a stored bill (sales_invoices columns). Null for an ordinary bill. */
export function invoiceOperatorNote(invoice: {
  tax_by_operator?: boolean | null;
  channel_name?: string | null;
  channel_order_ref?: string | null;
  operator_name?: string | null;
  operator_gstin?: string | null;
}): string | null {
  const channel = invoice.channel_name?.trim();
  if (!channel && !invoice.tax_by_operator) return null;
  const parts: string[] = [];
  if (channel) parts.push(`${channel} order${invoice.channel_order_ref ? ` ${invoice.channel_order_ref}` : ""}.`);
  if (invoice.tax_by_operator) {
    parts.push(operatorTaxNote({ name: channel ?? null, operatorName: invoice.operator_name, operatorGstin: invoice.operator_gstin }));
  }
  return parts.join(" ");
}
