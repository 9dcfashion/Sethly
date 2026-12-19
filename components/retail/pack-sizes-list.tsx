"use client";

import { useState } from "react";
import { Package, Pencil, Plus } from "lucide-react";
import { StatusBadge } from "@/components/shared/status-badge";
import { Button } from "@/components/ui/button";
import { PackSizeDialog } from "./pack-sizes-dialog";
import { ownUnitShort, ownUnitWords, packDetails, packTitle, type OwnUnit, type PackView } from "./pack-sizes-text";

export interface PackSizeRow extends PackView {
  id: string;
  isActive: boolean;
}

export interface PackUnitOption {
  code: string;
  /** Name in the units list ("Box", "Rolls"). */
  name: string;
  /** Friendly name shown to the owner ("Box", "Coil"). */
  label: string;
  /** Box, pack, carton…: offered first. */
  common: boolean;
}

/** The "Box or pack sizes" card under the product form. */
export function PackSizesList({
  productId,
  ownUnit,
  salePricePaise,
  packs,
  units,
  canManage,
}: {
  productId: string;
  ownUnit: OwnUnit;
  salePricePaise: number;
  packs: PackSizeRow[];
  units: PackUnitOption[];
  canManage: boolean;
}) {
  const [dialog, setDialog] = useState<{ open: boolean; pack: PackSizeRow | null; key: number }>({ open: false, pack: null, key: 0 });
  const used = new Set(packs.map((p) => p.unitCode));
  const canAdd = canManage && units.some((u) => !used.has(u.code));
  const unitName = (code: string) => units.find((u) => u.code === code)?.name ?? null;
  const ownWords = ownUnitWords(ownUnit.name);
  const example = ownUnit.allowDecimal ? `Coil of 90 ${ownUnitShort(ownUnit.code, ownUnit.name)}` : `Box of 12 ${ownWords}`;

  const open = (pack: PackSizeRow | null) => setDialog((d) => ({ open: true, pack, key: d.key + 1 }));

  return (
    <section aria-labelledby="pack-sizes-title" className="rounded-xl border bg-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h2 id="pack-sizes-title" className="text-sm font-semibold">
            Box or pack sizes
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {packs.length > 0
              ? `Each is billed on its own line at its own price. Stock stays in ${ownWords}.`
              : `Sell this by the box too, e.g. ${example}, with its own price and barcode. Stock stays in ${ownWords}.`}
          </p>
        </div>
        {canAdd && packs.length > 0 ? (
          <Button type="button" variant="outline" size="sm" onClick={() => open(null)}>
            <Plus aria-hidden /> Add size
          </Button>
        ) : null}
      </div>

      {packs.length > 0 ? (
        <ul className="mt-3 divide-y rounded-lg border">
          {packs.map((pack) => {
            const title = packTitle(pack, ownUnit, unitName(pack.unitCode));
            const body = (
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-center gap-2 text-sm font-medium">
                  {title}
                  {!pack.isActive ? <StatusBadge tone="gray" label="Not in use" /> : null}
                </span>
                <span className="mt-0.5 block text-xs break-words text-muted-foreground">
                  {packDetails(pack, ownUnit, unitName(pack.unitCode))}
                </span>
              </span>
            );
            return (
              <li key={pack.id}>
                {canManage ? (
                  <button
                    type="button"
                    className="flex min-h-12 w-full items-center gap-3 px-3 py-2.5 text-left outline-none transition-colors hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50"
                    onClick={() => open(pack)}
                  >
                    <Package className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                    {body}
                    <Pencil className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="sr-only">Edit</span>
                  </button>
                ) : (
                  <div className="flex min-h-12 items-center gap-3 px-3 py-2.5">
                    <Package className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                    {body}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      ) : canAdd ? (
        <Button type="button" variant="outline" className="mt-3 w-full sm:w-auto" onClick={() => open(null)}>
          <Plus aria-hidden /> Add a box or pack
        </Button>
      ) : null}

      {canManage && dialog.open ? (
        <PackSizeDialog
          key={dialog.key}
          open={dialog.open}
          onOpenChange={(next) => setDialog((d) => ({ ...d, open: next }))}
          productId={productId}
          ownUnit={ownUnit}
          salePricePaise={salePricePaise}
          pack={dialog.pack}
          units={units.filter((u) => !used.has(u.code) || u.code === dialog.pack?.unitCode)}
        />
      ) : null}
    </section>
  );
}
