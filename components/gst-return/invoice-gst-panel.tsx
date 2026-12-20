import { AlertTriangle, FileJson } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { AppContext } from "@/lib/auth/context";
import { stateLabel } from "@/lib/gst/states";
import { buildEinvoice, needsEwayBill } from "@/lib/gst-return/einvoice";
import { loadInvoiceEinvoice } from "@/lib/gst-return/einvoice-load";
import { loadGstSettings } from "@/lib/gst-return/load";
import { isServiceCode } from "@/lib/gst-return/uqc";
import { formatINR } from "@/lib/money";
import type { SalesInvoice } from "@/lib/types/db";
import { TransportDialog, type TransportValues } from "./transport-dialog";

interface TransportRow {
  ship_to_name: string | null;
  ship_to_gstin: string | null;
  ship_to_address: string | null;
  ship_to_city: string | null;
  ship_to_pincode: string | null;
  ship_to_state_code: string | null;
  transporter_id: string | null;
  transporter_name: string | null;
  transport_mode: "road" | "rail" | "air" | "ship" | null;
  vehicle_number: string | null;
  vehicle_type: "regular" | "odc";
  distance_km: number | null;
  transport_doc_number: string | null;
  transport_doc_date: string | null;
  eway_bill_number: string | null;
}

const MODE_LABEL: Record<string, string> = { road: "Road", rail: "Rail", air: "Air", ship: "Ship" };

/**
 * On a bill's page: the e-way bill and e-invoice block. Shown for B2B tax invoices and for
 * any bill moving goods above the e-way bill limit. Nothing is sent anywhere: the shop
 * downloads the e-invoice JSON for the IRP portal and types in the e-way bill number.
 */
export async function InvoiceGstPanel({
  ctx,
  invoice,
  hsnCodes,
}: {
  ctx: AppContext;
  invoice: SalesInvoice;
  hsnCodes: Array<string | null>;
}) {
  if (invoice.status !== "posted" || invoice.document_type !== "tax_invoice") return null;
  const settings = await loadGstSettings(ctx.supabase, ctx.business.id);
  const b2b = invoice.supply_type === "b2b";
  const eway = needsEwayBill(invoice.total_paise, hsnCodes, settings.eway_bill_threshold_paise);
  // A bill of services only (restaurant food, SAC 99…) moves no goods: no e-way bill block, unless the e-invoice part is needed.
  const servicesOnly = hsnCodes.length > 0 && hsnCodes.every((c) => isServiceCode(c));
  if (!eway && (!b2b || (servicesOnly && !settings.einvoice_enabled))) return null;

  const [{ data: row }, einvoiceInput] = await Promise.all([
    ctx.supabase.from("invoice_transport_details").select("*").eq("invoice_id", invoice.id).maybeSingle<TransportRow>(),
    b2b && settings.einvoice_enabled ? loadInvoiceEinvoice(ctx.supabase, { business: ctx.business, outlets: ctx.outlets }, invoice.id) : Promise.resolve(null),
  ]);
  const problems = einvoiceInput ? buildEinvoice(einvoiceInput).problems : [];
  const canEdit = ctx.can("sales.create") && (ctx.can("sales.view_all") || invoice.created_by === ctx.user.id);

  const initial: TransportValues = {
    ship_to_name: row?.ship_to_name ?? "",
    ship_to_gstin: row?.ship_to_gstin ?? "",
    ship_to_address: row?.ship_to_address ?? "",
    ship_to_city: row?.ship_to_city ?? "",
    ship_to_pincode: row?.ship_to_pincode ?? "",
    ship_to_state_code: row?.ship_to_state_code ?? "",
    transporter_id: row?.transporter_id ?? "",
    transporter_name: row?.transporter_name ?? "",
    transport_mode: row?.transport_mode ?? "road",
    vehicle_number: row?.vehicle_number ?? "",
    vehicle_type: row?.vehicle_type ?? "regular",
    distance_km: row?.distance_km === null || row?.distance_km === undefined ? "" : String(row.distance_km),
    transport_doc_number: row?.transport_doc_number ?? "",
    transport_doc_date: row?.transport_doc_date ?? "",
    eway_bill_number: row?.eway_bill_number ?? "",
  };

  const details = [
    row?.transport_mode ? `${MODE_LABEL[row.transport_mode]}${row.vehicle_number ? ` · ${row.vehicle_number}` : ""}${row.vehicle_type === "odc" ? " (ODC)" : ""}` : null,
    row?.transporter_name || row?.transporter_id ? `Transporter: ${[row.transporter_name, row.transporter_id].filter(Boolean).join(", ")}` : null,
    row?.distance_km ? `${row.distance_km} km` : null,
    row?.transport_doc_number ? `Doc ${row.transport_doc_number}` : null,
  ].filter(Boolean);
  const shipTo = row?.ship_to_name || row?.ship_to_address
    ? [row.ship_to_name, row.ship_to_address, row.ship_to_city, row.ship_to_pincode, stateLabel(row.ship_to_state_code)].filter(Boolean).join(", ")
    : null;

  return (
    <section aria-label="E-way bill and e-invoice" className="rounded-xl border bg-card p-4">
      <h2 className="mb-2 text-xs font-medium tracking-wide text-muted-foreground uppercase">E-way bill{b2b && settings.einvoice_enabled ? " and e-invoice" : ""}</h2>
      {eway && !row?.eway_bill_number ? (
        <p className="mb-2 flex items-start gap-1.5 text-sm text-amber-800">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
          Goods worth more than {formatINR(settings.eway_bill_threshold_paise)} move on this bill, so an e-way bill is needed.{" "}
          {b2b && settings.einvoice_enabled ? "Add the transport details: the IRP makes the e-way bill with the e-invoice." : "Add the transport details, then make it on the e-way bill portal."}
        </p>
      ) : null}
      <div className="grid gap-0.5 text-sm">
        {row?.eway_bill_number ? <p className="tabular font-medium">E-way bill no. {row.eway_bill_number}</p> : null}
        {details.length > 0 ? <p>{details.join(" · ")}</p> : null}
        {shipTo ? <p className="text-muted-foreground">Ship to: {shipTo}</p> : null}
        {!row ? <p className="text-muted-foreground">No transport details yet.</p> : null}
      </div>
      {problems.length > 0 ? (
        <ul className="mt-2 list-disc pl-5 text-sm text-amber-800">
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      ) : null}
      <div className="mt-3 flex flex-wrap gap-2">
        {canEdit ? <TransportDialog invoiceId={invoice.id} initial={initial} hasDetails={!!row} /> : null}
        {einvoiceInput && (ctx.can("sales.create") || ctx.can("reports.export")) ? (
          <Button variant="outline" asChild>
            <a href={`/app/reports/gst/export?file=einvoice&invoice=${invoice.id}`} download>
              <FileJson /> E-invoice JSON
            </a>
          </Button>
        ) : null}
      </div>
    </section>
  );
}
