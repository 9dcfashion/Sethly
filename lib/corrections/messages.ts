import { formatDate } from "@/lib/dates";
import { formatINR } from "@/lib/money";

/**
 * WhatsApp texts sent after a bill moves to another customer (D18): the first customer is told
 * the entry was a mistake and has been removed, the second that the bill is now on their
 * khata. Each carries the customer's statement link when there is one.
 */

export interface MovedBillMessage {
  shopName: string;
  customerName: string | null;
  invoiceNumber: string;
  invoiceDate: string;
  totalPaise: number;
  newInvoiceNumber?: string;
  gstin?: string | null;
  link: string | null;
}

const hello = (name: string | null) => (name ? `Namaste ${name},` : "Namaste,");

export function removedFromKhataMessage(m: MovedBillMessage): string {
  return [
    hello(m.customerName),
    `Correction from ${m.shopName}: the bill ${m.invoiceNumber} of ${formatDate(m.invoiceDate)} for ${formatINR(m.totalPaise)} was put on your khata by mistake and has been removed. Your own payments stay with you.`,
    m.link ? `Your corrected statement: ${m.link}` : null,
    "Sorry for the trouble.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function addedToKhataMessage(m: MovedBillMessage): string {
  return [
    hello(m.customerName),
    `${m.shopName}: bill ${m.newInvoiceNumber ?? m.invoiceNumber} for ${formatINR(m.totalPaise)} is now in your name${m.gstin ? ` with GSTIN ${m.gstin}` : ""} (in place of ${m.invoiceNumber} of ${formatDate(m.invoiceDate)}).`,
    m.link ? `Your statement: ${m.link}` : null,
  ]
    .filter(Boolean)
    .join("\n\n");
}
