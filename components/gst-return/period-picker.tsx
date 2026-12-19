"use client";

import { Loader2 } from "lucide-react";
import { NativeSelect } from "@/components/shared/field";
import { useListParams } from "@/components/shared/list-controls";

/** Month (and GSTIN, when the business has more than one) for the GST pack, kept in the URL. */
export function GstPeriodPicker({
  months,
  month,
  gstins,
  gstin,
}: {
  months: Array<{ key: string; label: string }>;
  month: string;
  gstins: string[];
  gstin: string | null;
}) {
  const { setParams, pending } = useListParams();
  return (
    <div className="mb-4 flex flex-wrap items-center gap-2">
      <NativeSelect aria-label="Month" value={month} onChange={(e) => setParams({ month: e.target.value })} className="w-auto min-w-44">
        {months.map((m) => (
          <option key={m.key} value={m.key}>
            {m.label}
          </option>
        ))}
      </NativeSelect>
      {gstins.length > 1 ? (
        <NativeSelect
          aria-label="GSTIN"
          value={gstin ?? gstins[0]}
          onChange={(e) => setParams({ gstin: e.target.value })}
          className="tabular w-auto min-w-52"
        >
          {gstins.map((g) => (
            <option key={g} value={g}>
              GSTIN {g}
            </option>
          ))}
        </NativeSelect>
      ) : null}
      {pending ? <Loader2 className="size-4 animate-spin text-muted-foreground" aria-label="Loading" /> : null}
    </div>
  );
}
