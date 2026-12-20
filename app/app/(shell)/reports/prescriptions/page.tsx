import { FileText } from "lucide-react";
import { EmptyState } from "@/components/shared/empty-state";
import { FilterDate } from "@/components/shared/list-controls";
import { PageHeader } from "@/components/shared/page-header";
import { requirePage } from "@/lib/auth/context";
import { addDays, formatDate, istDateString } from "@/lib/dates";
import { param, type SearchParams } from "@/lib/list";
import { formatQty } from "@/lib/money";

export const metadata = { title: "Prescription register" };

/** Schedule H register (D09): every prescription medicine sold, with the doctor, patient and batch. */
export default async function PrescriptionRegisterPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const ctx = await requirePage("reports.view");
  const sp = await searchParams;
  const today = istDateString();
  const to = /^\d{4}-\d{2}-\d{2}$/.test(param(sp, "date")) ? param(sp, "date") : today;
  const from = addDays(to, -30);
  const { data } = await ctx.supabase.rpc("prescription_register", { p_business_id: ctx.business.id, p_from: from, p_to: to });
  const rows = (data ?? []) as Array<{
    invoice_id: string;
    invoice_number: string;
    invoice_date: string;
    patient_name: string | null;
    doctor_name: string | null;
    doctor_reg_no: string | null;
    rx_no: string | null;
    item: string;
    quantity: string | number;
    unit_code: string;
    batch_no: string | null;
    expiry_date: string | null;
    status: string;
  }>;
  return (
    <>
      <PageHeader title="Prescription register" description={`Schedule H medicines sold from ${formatDate(from)} to ${formatDate(to)}.`} backHref="/app/reports" />
      <div className="mb-4">
        <FilterDate param="date" label="Up to" />
      </div>
      {rows.length === 0 ? (
        <EmptyState icon={FileText} title="No prescription medicines sold" description="Mark a medicine 'Needs a prescription' on its product page; the till then asks for the prescription." />
      ) : (
        <div className="overflow-x-auto rounded-xl border bg-card">
          <table className="w-full min-w-[860px] text-sm">
            <thead className="border-b bg-muted/50 text-left text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2 font-medium">Date</th>
                <th className="px-3 py-2 font-medium">Bill</th>
                <th className="px-3 py-2 font-medium">Patient</th>
                <th className="px-3 py-2 font-medium">Doctor (reg. no.)</th>
                <th className="px-3 py-2 font-medium">Medicine</th>
                <th className="px-3 py-2 text-right font-medium">Qty</th>
                <th className="px-3 py-2 font-medium">Batch · expiry</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {rows.map((r, i) => (
                <tr key={`${r.invoice_id}-${i}`} className={r.status === "cancelled" ? "text-muted-foreground line-through" : ""}>
                  <td className="tabular px-3 py-2">{formatDate(r.invoice_date)}</td>
                  <td className="tabular px-3 py-2">{r.invoice_number}</td>
                  <td className="px-3 py-2">{r.patient_name ?? <span className="text-[#b85f00]">Not noted</span>}</td>
                  <td className="px-3 py-2">
                    {r.doctor_name ?? "—"}
                    {r.doctor_reg_no ? <span className="text-muted-foreground"> ({r.doctor_reg_no})</span> : null}
                    {r.rx_no ? <span className="block text-xs text-muted-foreground">Rx {r.rx_no}</span> : null}
                  </td>
                  <td className="px-3 py-2">{r.item}</td>
                  <td className="tabular px-3 py-2 text-right">
                    {formatQty(r.quantity)} {r.unit_code}
                  </td>
                  <td className="px-3 py-2">
                    {r.batch_no ?? "—"}
                    {r.expiry_date ? <span className="text-muted-foreground"> · {formatDate(r.expiry_date)}</span> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
