/**
 * A company's GST bill from a table (B2B): the company's name, GSTIN and
 * address on the invoice, and the right tax.
 *
 * Restaurant service is taxed where it is performed (IGST Act s.12(4)), and
 * packed goods handed over at the counter are supplied where they are handed
 * over, so the place of supply stays the restaurant's state: CGST + SGST even
 * when the company's GSTIN is from another state. The invoice still prints the
 * company's GSTIN, so the company can claim what the law allows.
 * Pure functions and the input schema, unit tested.
 */
import { z } from "zod";
import { validateGstin } from "@/lib/gst";
import { gstinRequired, pincodeOptional, uuidOptional } from "@/lib/validation/common";

/** Why the place of supply is the restaurant's state (written to the audit log with the bill). */
export const RESTAURANT_POS_REASON = "Restaurant service: taxed where the food is served (IGST Act s.12(4)), not in the buyer's state";

export const companyBillSchema = z.object({
  /** A saved company picked from the list (customers with a GSTIN). Null = typed in. */
  customer_id: uuidOptional,
  gstin: gstinRequired,
  name: z.string().trim().min(2, "Enter the company's name as on its GST registration").max(150, "The company name is too long"),
  address: z.string().trim().min(5, "Enter the company's address").max(400, "The address is too long"),
  pincode: pincodeOptional,
});

export type CompanyBillInput = z.input<typeof companyBillSchema>;
export type CompanyBill = z.output<typeof companyBillSchema>;

/** A saved company the cashier can pick. */
export interface SavedCompany {
  id: string;
  name: string;
  gstin: string;
  address: string | null;
  pincode: string | null;
}

/** The parts of the sale payload a company bill changes. */
export interface CompanySaleFields {
  supply_type: "b2b";
  customer: {
    name: string;
    phone: string | null;
    email: string | null;
    gstin: string;
    address: string;
    pincode: string | null;
    state_code: string | null;
  };
  place_of_supply_override: { state_code: string; reason: string } | null;
}

/**
 * Sale fields for a company bill. `sellerState` is the outlet's state (as
 * `postInvoice` works it out). When the GSTIN is from another state the place
 * of supply is pinned to the restaurant's state, so the bill keeps CGST + SGST.
 */
export function companySaleFields(
  company: CompanyBill,
  sellerState: string,
  contact: { phone: string | null; email: string | null } = { phone: null, email: null },
): CompanySaleFields {
  const buyerState = validateGstin(company.gstin).stateCode ?? null;
  return {
    supply_type: "b2b",
    customer: {
      name: company.name,
      phone: contact.phone,
      email: contact.email,
      gstin: company.gstin,
      address: company.address,
      pincode: company.pincode ?? null,
      state_code: buyerState,
    },
    place_of_supply_override: buyerState && buyerState !== sellerState ? { state_code: sellerState, reason: RESTAURANT_POS_REASON } : null,
  };
}

/** One line for the saved-company list: "Acme Foods · 29ABCDE1234F1Z5". */
export function companyLabel(company: Pick<SavedCompany, "name" | "gstin">): string {
  return `${company.name} · ${company.gstin}`;
}

/** The address of a saved customer record as one line. */
export function customerAddress(row: { address_line1?: string | null; address_line2?: string | null; city?: string | null }): string | null {
  const parts = [row.address_line1, row.address_line2, row.city].map((p) => p?.trim()).filter((p): p is string => !!p);
  return parts.length > 0 ? parts.join(", ") : null;
}
