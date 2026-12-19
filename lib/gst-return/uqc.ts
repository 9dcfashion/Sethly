/**
 * Unit Quantity Codes accepted by the GST portal in the HSN summary (Table 12).
 * The app's units are already UQC codes; anything else is reported as OTH.
 * Services (SAC codes, chapter 99) are reported with UQC "NA" and quantity 0.
 */
export const GST_UQC_CODES: ReadonlySet<string> = new Set([
  "BAG", "BAL", "BDL", "BKL", "BOU", "BOX", "BTL", "BUN", "CAN", "CBM", "CCM", "CMS", "CTN", "DOZ", "DRM",
  "GGK", "GMS", "GRS", "GYD", "KGS", "KLR", "KME", "LTR", "MLT", "MTR", "MTS", "NOS", "OTH", "PAC", "PCS",
  "PRS", "QTL", "ROL", "SET", "SQF", "SQM", "SQY", "TBS", "TGM", "THD", "TON", "TUB", "UGS", "UNT", "YDS",
]);

/** True for a SAC (service) code. */
export function isServiceCode(code: string | null | undefined): boolean {
  return (code ?? "").trim().startsWith("99");
}

/** The UQC to report for a line: "NA" for services, the unit when the portal knows it, else "OTH". */
export function uqcFor(hsnCode: string | null | undefined, unitCode: string | null | undefined): string {
  if (isServiceCode(hsnCode)) return "NA";
  const unit = (unitCode ?? "").trim().toUpperCase();
  return GST_UQC_CODES.has(unit) ? unit : "OTH";
}
