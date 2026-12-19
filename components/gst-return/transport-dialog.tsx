"use client";

import { useState } from "react";
import { Loader2, Truck } from "lucide-react";
import { Field } from "@/components/shared/field";
import { StateSelect } from "@/components/shared/state-select";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { saveTransportAction } from "@/lib/gst-return/actions";
import { useAction } from "@/lib/use-action";
import { cn } from "@/lib/utils";

export interface TransportValues {
  ship_to_name: string;
  ship_to_gstin: string;
  ship_to_address: string;
  ship_to_city: string;
  ship_to_pincode: string;
  ship_to_state_code: string;
  transporter_id: string;
  transporter_name: string;
  transport_mode: "" | "road" | "rail" | "air" | "ship";
  vehicle_number: string;
  vehicle_type: "regular" | "odc";
  distance_km: string;
  transport_doc_number: string;
  transport_doc_date: string;
  eway_bill_number: string;
}

const MODES: Array<{ value: TransportValues["transport_mode"]; label: string }> = [
  { value: "road", label: "Road" },
  { value: "rail", label: "Rail" },
  { value: "air", label: "Air" },
  { value: "ship", label: "Ship" },
];

/**
 * Ship-to and transport details of a bill on one form. Everything is optional:
 * the vehicle can be added later. Road is picked by default (most shops).
 */
export function TransportDialog({ invoiceId, initial, hasDetails }: { invoiceId: string; initial: TransportValues; hasDetails: boolean }) {
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState<TransportValues>(initial);
  const [shipTo, setShipTo] = useState(!!(initial.ship_to_name || initial.ship_to_address || initial.ship_to_pincode));
  const [errors, setErrors] = useState<Record<string, string[]>>({});
  const { run, pending } = useAction();

  const set = <K extends keyof TransportValues>(key: K, value: TransportValues[K]) => setValues((v) => ({ ...v, [key]: value }));
  const err = (key: keyof TransportValues) => errors[key]?.[0] ?? null;
  const input = (key: keyof TransportValues, props: React.ComponentProps<typeof Input> = {}) => (
    <Input id={`t-${key}`} value={values[key]} onChange={(e) => set(key, e.target.value as never)} aria-invalid={!!err(key)} {...props} />
  );

  function save() {
    const payload = {
      invoice_id: invoiceId,
      ...values,
      ...(shipTo
        ? {}
        : { ship_to_name: "", ship_to_gstin: "", ship_to_address: "", ship_to_city: "", ship_to_pincode: "", ship_to_state_code: "" }),
      transport_mode: values.transport_mode || null,
    };
    run(() => saveTransportAction(payload), {
      success: "Transport details saved",
      onSuccess: () => {
        setErrors({});
        setOpen(false);
      },
      onError: (_e, fieldErrors) => setErrors(fieldErrors ?? {}),
    });
  }

  const road = values.transport_mode === "road" || values.transport_mode === "";

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && setOpen(next)}>
      <DialogTrigger asChild>
        <Button variant="outline">
          <Truck /> {hasDetails ? "Edit transport details" : "Add transport details"}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Transport details</DialogTitle>
          <DialogDescription>For the e-way bill. Fill in what you know now; the vehicle can be added later.</DialogDescription>
        </DialogHeader>

        <div className="grid gap-4">
          <div role="radiogroup" aria-label="Transport mode" className="grid grid-cols-4 gap-1 rounded-lg bg-muted p-1">
            {MODES.map((m) => {
              const active = values.transport_mode === m.value || (m.value === "road" && values.transport_mode === "");
              return (
                <button
                  key={m.value}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => set("transport_mode", m.value)}
                  className={cn(
                    "h-9 rounded-md text-sm font-medium outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                    active ? "bg-background shadow-sm" : "text-muted-foreground",
                  )}
                >
                  {m.label}
                </button>
              );
            })}
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            {road ? (
              <Field label="Vehicle number" htmlFor="t-vehicle_number" error={err("vehicle_number")}>
                {input("vehicle_number", { placeholder: "MH12AB1234", autoCapitalize: "characters" })}
              </Field>
            ) : (
              <Field label={values.transport_mode === "rail" ? "Railway receipt no." : values.transport_mode === "air" ? "Airway bill no." : "Bill of lading no."} htmlFor="t-transport_doc_number" error={err("transport_doc_number")}>
                {input("transport_doc_number")}
              </Field>
            )}
            {road ? (
              <Field label="Distance (km)" htmlFor="t-distance_km" error={err("distance_km")} hint="Leave empty to let the portal work it out">
                {input("distance_km", { inputMode: "numeric" })}
              </Field>
            ) : (
              <Field label="Date" htmlFor="t-transport_doc_date" error={err("transport_doc_date")}>
                {input("transport_doc_date", { type: "date" })}
              </Field>
            )}
            <Field label="Transporter ID (if a transporter carries it)" htmlFor="t-transporter_id" error={err("transporter_id")}>
              {input("transporter_id", { placeholder: "15-character GSTIN or TRANSIN", autoCapitalize: "characters" })}
            </Field>
            <Field label="Transporter name" htmlFor="t-transporter_name" error={err("transporter_name")}>
              {input("transporter_name")}
            </Field>
            {road ? (
              <label className="flex items-center gap-2 text-sm sm:col-span-2">
                <input type="checkbox" checked={values.vehicle_type === "odc"} onChange={(e) => set("vehicle_type", e.target.checked ? "odc" : "regular")} className="size-4" />
                Over-dimensional cargo (ODC)
              </label>
            ) : null}
          </div>

          <label className="flex items-center gap-2 text-sm font-medium">
            <input type="checkbox" checked={shipTo} onChange={(e) => setShipTo(e.target.checked)} className="size-4" />
            Goods go to a different address than the bill
          </label>
          {shipTo ? (
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Ship to (name)" htmlFor="t-ship_to_name" error={err("ship_to_name")}>
                {input("ship_to_name")}
              </Field>
              <Field label="GSTIN (if registered)" htmlFor="t-ship_to_gstin" error={err("ship_to_gstin")}>
                {input("ship_to_gstin", { autoCapitalize: "characters" })}
              </Field>
              <Field label="Address" htmlFor="t-ship_to_address" error={err("ship_to_address")} className="sm:col-span-2">
                {input("ship_to_address")}
              </Field>
              <Field label="City" htmlFor="t-ship_to_city" error={err("ship_to_city")}>
                {input("ship_to_city")}
              </Field>
              <Field label="PIN code" htmlFor="t-ship_to_pincode" error={err("ship_to_pincode")}>
                {input("ship_to_pincode", { inputMode: "numeric", maxLength: 6 })}
              </Field>
              <Field label="State" htmlFor="t-ship_to_state_code" error={err("ship_to_state_code")} className="sm:col-span-2">
                <StateSelect id="t-ship_to_state_code" value={values.ship_to_state_code} onChange={(e) => set("ship_to_state_code", e.target.value)} />
              </Field>
            </div>
          ) : null}

          <Field label="E-way bill number (after you make it)" htmlFor="t-eway_bill_number" error={err("eway_bill_number")}>
            {input("eway_bill_number", { inputMode: "numeric", placeholder: "12 digits" })}
          </Field>
        </div>

        <DialogFooter>
          <Button onClick={save} disabled={pending} className="w-full sm:w-auto">
            {pending ? <Loader2 className="animate-spin" aria-hidden /> : null} Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
