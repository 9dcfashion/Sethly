import { FilePenLine } from "lucide-react";
import { correctionsSummary, type CorrectionsData } from "@/lib/corrections/gst";
import { formatINR } from "@/lib/money";

/**
 * GST page: the month's corrections in one card for the owner (D26): amendments of filed months
 * with the tax change by head, credit notes for an amount only, discounts outside GST, and bills
 * whose buyer was changed. Nothing when the month has none.
 */
export function CorrectionsCard({ corrections, monthLabel }: { corrections: CorrectionsData | undefined; monthLabel: string }) {
  const s = correctionsSummary(corrections);
  if (s.amendments + s.commercialCount + s.valueNoteCount + s.reissues === 0) return null;
  const t = s.taxDelta;
  const heads = [
    t.igstPaise ? `IGST ${t.igstPaise > 0 ? "+" : "−"}${formatINR(Math.abs(t.igstPaise))}` : null,
    t.cgstPaise ? `CGST ${t.cgstPaise > 0 ? "+" : "−"}${formatINR(Math.abs(t.cgstPaise))}` : null,
    t.sgstPaise ? `SGST ${t.sgstPaise > 0 ? "+" : "−"}${formatINR(Math.abs(t.sgstPaise))}` : null,
    t.cessPaise ? `Cess ${t.cessPaise > 0 ? "+" : "−"}${formatINR(Math.abs(t.cessPaise))}` : null,
  ].filter(Boolean);
  return (
    <section aria-label="Corrections this month" className="mb-4 rounded-xl border bg-card p-4 text-sm">
      <h2 className="mb-2 flex items-center gap-2 font-medium">
        <FilePenLine className="size-4 text-muted-foreground" aria-hidden /> Corrections in {monthLabel}
      </h2>
      <ul className="grid gap-1">
        {s.amendments > 0 ? (
          <li>
            {s.amendments === 1 ? "1 amendment" : `${s.amendments} amendments`} of filed months (Table 9A/10): net tax change {formatINR(s.netTaxPaise)}
            {heads.length > 0 ? `; by head ${heads.join(" / ")}` : ""}. The filed months stay as filed.
          </li>
        ) : null}
        {s.valueNoteCount > 0 ? <li>{s.valueNoteCount === 1 ? "1 credit note" : `${s.valueNoteCount} credit notes`} for an amount only (price drop, rate difference): in Table 9B for registered buyers and B2C large bills, otherwise taken off Table 7 (B2C small).</li> : null}
        {s.commercialCount > 0 ? (
          <li>
            {s.commercialCount === 1 ? "1 discount note" : `${s.commercialCount} discount notes`} outside GST: {formatINR(s.commercialPaise)}, no GST reduced, not in GSTR-1.
          </li>
        ) : null}
        {s.reissues > 0 ? <li>{s.reissues === 1 ? "1 bill" : `${s.reissues} bills`} made again for the right buyer (the old ones are cancelled or credit-noted).</li> : null}
      </ul>
    </section>
  );
}
