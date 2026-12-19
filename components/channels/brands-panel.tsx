"use client";

import { useState } from "react";
import { Loader2, Pencil, Plus, Store } from "lucide-react";
import { EmptyState } from "@/components/shared/empty-state";
import { Field, NativeSelect } from "@/components/shared/field";
import { StatusBadge } from "@/components/shared/status-badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { assignBrandAction, saveBrandAction } from "@/lib/channels/actions";
import type { PricedDish } from "@/lib/channels/queries";
import { BRAND_COLORS, type BrandRow } from "@/lib/channels/types";
import { useAction } from "@/lib/use-action";
import { cn } from "@/lib/utils";

/**
 * Cloud kitchen brands under one GSTIN: a brand per menu category (a dish can
 * have its own). App orders are entered under a brand; the KOT and kitchen
 * screen show it, and sales are reported by brand.
 */
export function BrandsPanel({
  brands,
  categories,
  dishes,
}: {
  brands: BrandRow[];
  categories: Array<{ id: string; name: string; brand_id: string | null }>;
  dishes: PricedDish[];
}) {
  const { run, pending } = useAction();
  const [editing, setEditing] = useState<BrandRow | "new" | null>(null);
  const [showDishes, setShowDishes] = useState(false);
  const active = brands.filter((b) => b.is_active);
  const brandName = new Map(brands.map((b) => [b.id, b.name]));

  function assign(brandId: string, target: { category?: string; product?: string }) {
    run(
      () =>
        assignBrandAction({
          brand_id: brandId || null,
          category_ids: target.category ? [target.category] : [],
          product_ids: target.product ? [target.product] : [],
        }),
      { success: brandId ? `Now under ${brandName.get(brandId)}` : "Taken off the brand" },
    );
  }

  return (
    <div className="grid gap-5">
      <div className="flex flex-wrap gap-2">
        {brands.map((b) => (
          <button
            key={b.id}
            type="button"
            onClick={() => setEditing(b)}
            className="inline-flex min-h-10 items-center gap-2 rounded-full border-2 bg-background px-3 text-sm font-semibold"
            style={{ borderColor: b.color }}
          >
            <span className="size-3 rounded-full" style={{ background: b.color }} aria-hidden />
            {b.name}
            {!b.is_active ? <StatusBadge tone="gray" label="Off" /> : <Pencil className="size-3.5 text-muted-foreground" aria-hidden />}
          </button>
        ))}
        <Button variant="outline" onClick={() => setEditing("new")}>
          <Plus aria-hidden />
          Add brand
        </Button>
      </div>

      {active.length === 0 ? (
        <EmptyState icon={Store} title="No brands" description="Only for a kitchen that sells under more than one name (a biryani brand, a rolls brand…). Others can skip this." />
      ) : (
        <>
          <section aria-labelledby="brand-categories">
            <h2 id="brand-categories" className="mb-2 text-base font-semibold">
              Menu sections
            </h2>
            {categories.length === 0 ? <p className="text-sm text-muted-foreground">Your menu has no sections yet: set brands per dish below.</p> : null}
            <ul className="grid gap-2 sm:grid-cols-2">
              {categories.map((c) => (
                <li key={c.id} className="flex items-center justify-between gap-3 rounded-xl border bg-card px-3 py-2">
                  <span className="min-w-0 truncate font-medium">{c.name}</span>
                  <NativeSelect aria-label={`Brand of ${c.name}`} className="h-10 w-44" value={c.brand_id ?? ""} disabled={pending} onChange={(e) => assign(e.target.value, { category: c.id })}>
                    <option value="">No brand</option>
                    {active.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name}
                      </option>
                    ))}
                  </NativeSelect>
                </li>
              ))}
            </ul>
          </section>
          <section aria-labelledby="brand-dishes">
            <div className="mb-2 flex items-center gap-3">
              <h2 id="brand-dishes" className="text-base font-semibold">
                Dishes with their own brand
              </h2>
              <Button variant="ghost" size="sm" onClick={() => setShowDishes((v) => !v)}>
                {showDishes ? "Hide dishes" : "Show every dish"}
              </Button>
            </div>
            <ul className="grid gap-2 sm:grid-cols-2">
              {dishes
                .filter((d) => showDishes || d.brand_id)
                .map((d) => (
                  <li key={d.id} className="flex items-center justify-between gap-3 rounded-xl border bg-card px-3 py-2">
                    <span className="min-w-0 truncate">{d.name}</span>
                    <NativeSelect aria-label={`Brand of ${d.name}`} className="h-10 w-44" value={d.brand_id ?? ""} disabled={pending} onChange={(e) => assign(e.target.value, { product: d.id })}>
                      <option value="">From its section</option>
                      {active.map((b) => (
                        <option key={b.id} value={b.id}>
                          {b.name}
                        </option>
                      ))}
                    </NativeSelect>
                  </li>
                ))}
            </ul>
          </section>
        </>
      )}

      <Dialog open={editing !== null} onOpenChange={(open) => !open && setEditing(null)}>
        <DialogContent className="sm:max-w-sm">{editing !== null ? <BrandForm brand={editing === "new" ? null : editing} onDone={() => setEditing(null)} /> : null}</DialogContent>
      </Dialog>
    </div>
  );
}

function BrandForm({ brand, onDone }: { brand: BrandRow | null; onDone: () => void }) {
  const { run, pending } = useAction();
  const [name, setName] = useState(brand?.name ?? "");
  const [color, setColor] = useState(brand?.color ?? BRAND_COLORS[1]);
  const [active, setActive] = useState(brand?.is_active ?? true);
  return (
    <form
      noValidate
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        run(() => saveBrandAction({ id: brand?.id ?? null, name, color, is_active: active }), { success: `${name} saved`, onSuccess: onDone });
      }}
    >
      <DialogHeader>
        <DialogTitle>{brand ? `Change ${brand.name}` : "Add a brand"}</DialogTitle>
        <DialogDescription>The KOT and the kitchen screen show it; reports add up its sales.</DialogDescription>
      </DialogHeader>
      <Field label="Name" htmlFor="brand-name" required>
        <Input id="brand-name" autoFocus maxLength={60} className="h-11" value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      <div role="radiogroup" aria-label="Colour" className="flex flex-wrap gap-2">
        {BRAND_COLORS.map((c) => (
          <button
            key={c}
            type="button"
            role="radio"
            aria-checked={color === c}
            aria-label={c}
            onClick={() => setColor(c)}
            className={cn("size-9 rounded-full border-2", color === c ? "border-foreground ring-2 ring-offset-2" : "border-transparent")}
            style={{ background: c }}
          />
        ))}
      </div>
      {brand ? (
        <label htmlFor="brand-active" className="flex min-h-11 items-center justify-between gap-3 rounded-xl border px-3 text-sm font-medium">
          Taking orders under this brand
          <Switch id="brand-active" checked={active} onCheckedChange={setActive} />
        </label>
      ) : null}
      <DialogFooter>
        <Button type="submit" size="lg" disabled={pending}>
          {pending ? <Loader2 className="animate-spin" aria-hidden /> : null}
          Save
        </Button>
      </DialogFooter>
    </form>
  );
}
