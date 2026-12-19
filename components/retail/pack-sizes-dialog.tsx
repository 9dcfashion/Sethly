"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { Trash2 } from "lucide-react";
import { Controller, useForm, useWatch } from "react-hook-form";
import { toast } from "sonner";
import { Field, MoneyInput, NativeSelect } from "@/components/shared/field";
import { SubmitButton } from "@/components/shared/submit-button";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Decimal, formatQty, paiseToRupees, roundPaise, rupeesToPaise } from "@/lib/money";
import { deletePackSizeAction, savePackSizeAction } from "@/lib/retail/pack-actions";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";
import { packSizeSchema, type PackSizeInput } from "@/lib/validation/packs";
import type { PackSizeRow, PackUnitOption } from "./pack-sizes-list";
import { autoPackHint, ownUnitWords, packTitle, packWord, perUnitPrice, plural, rupees, typedFactor, type OwnUnit } from "./pack-sizes-text";

/** Add or edit one box / pack size of a product. */
export function PackSizeDialog({
  open,
  onOpenChange,
  productId,
  ownUnit,
  salePricePaise,
  pack,
  units,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  productId: string;
  ownUnit: OwnUnit;
  /** The product's own selling price, for "12 × ₹30 = ₹360 loose". */
  salePricePaise: number;
  /** Null when adding. */
  pack: PackSizeRow | null;
  /** Units this pack may use (not the product's own unit, not another pack's). */
  units: PackUnitOption[];
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  // Cut lengths come in coils; everything else usually in boxes.
  const firstUnit = (ownUnit.allowDecimal ? units.find((u) => u.code === "ROL") : undefined) ?? units[0];

  const form = useForm<PackSizeInput>({
    // raw: the Server Action parses the same strings again.
    resolver: zodResolver(packSizeSchema, undefined, { raw: true }),
    defaultValues: {
      id: pack?.id ?? null,
      product_id: productId,
      unit_code: pack?.unitCode ?? firstUnit?.code ?? "",
      factor: pack ? String(pack.factor) : "",
      price: pack ? paiseToRupees(pack.pricePaise) : "",
      mrp: pack?.mrpPaise != null ? paiseToRupees(pack.mrpPaise) : "",
      barcode: pack?.barcode ?? "",
      auto_pack: pack?.autoPack ?? true,
    },
  });
  const { errors } = form.formState;
  const [unitCode, factorValue, priceValue] = useWatch({ control: form.control, name: ["unit_code", "factor", "price"] });

  const unit = units.find((u) => u.code === unitCode);
  const word = packWord(String(unitCode ?? ""), unit?.name);
  const lower = word.toLowerCase();
  const ownWords = ownUnitWords(ownUnit.name);
  const factor = typedFactor(factorValue);
  const pricePaise = rupeesToPaise(typeof priceValue === "number" ? priceValue : (priceValue ?? ""));
  const loosePaise = factor !== null && salePricePaise > 0 ? roundPaise(new Decimal(salePricePaise).times(factor)) : null;

  const close = () => onOpenChange(false);
  const done = (message: string) => {
    toast.success(message);
    close();
    router.refresh();
  };

  const onSubmit = form.handleSubmit((values) =>
    run(() => savePackSizeAction(values), {
      onSuccess: () => done(pack ? "Size saved" : `${word} added`),
      onError: (_e, fieldErrors) => {
        for (const [name, messages] of Object.entries(fieldErrors ?? {})) {
          if (name !== "_form" && messages[0]) form.setError(name as keyof PackSizeInput, { message: messages[0] });
        }
      },
    }),
  );

  const remove = () => {
    if (!pack) return;
    run(() => deletePackSizeAction({ id: pack.id }), { onSuccess: () => done("Size removed") });
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <DialogContent className="max-h-[92dvh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{pack ? packTitle(pack, ownUnit, unit?.name) : "Add a box or pack"}</DialogTitle>
          <DialogDescription>
            Billed on its own line at its own price. Each one sold takes {factor !== null ? formatQty(factor) : "that many"} {ownWords} out of
            stock.
          </DialogDescription>
        </DialogHeader>
        <form noValidate onSubmit={onSubmit} className="grid gap-4">
          <div className="grid gap-4 sm:grid-cols-[2fr_3fr] sm:gap-3">
            <Field label="Sold as" htmlFor="pack_unit" required error={errors.unit_code?.message}>
              <NativeSelect id="pack_unit" aria-invalid={!!errors.unit_code} {...form.register("unit_code")}>
                {units.filter((u) => u.common).map((u) => (
                  <option key={u.code} value={u.code}>
                    {u.label}
                  </option>
                ))}
                {units.some((u) => !u.common) ? (
                  <optgroup label="Other units">
                    {units.filter((u) => !u.common).map((u) => (
                      <option key={u.code} value={u.code}>
                        {u.label}
                      </option>
                    ))}
                  </optgroup>
                ) : null}
              </NativeSelect>
            </Field>
            <Field
              label={`How many ${ownWords} in one`}
              htmlFor="pack_factor"
              required
              error={errors.factor?.message}
              hint={ownUnit.allowDecimal ? "Up to 3 decimals" : undefined}
            >
              <Input
                id="pack_factor"
                inputMode={ownUnit.allowDecimal ? "decimal" : "numeric"}
                autoComplete="off"
                autoFocus={!pack}
                placeholder={ownUnit.allowDecimal ? "90" : "12"}
                className="tabular"
                aria-invalid={!!errors.factor}
                {...form.register("factor")}
              />
            </Field>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <Field label={`Price of one ${lower}`} htmlFor="pack_price" required error={errors.price?.message}>
              <MoneyInput id="pack_price" aria-invalid={!!errors.price} {...form.register("price")} />
            </Field>
            <Field label="MRP" htmlFor="pack_mrp" error={errors.mrp?.message} hint={`Printed on the ${lower}, if any`}>
              <MoneyInput id="pack_mrp" aria-invalid={!!errors.mrp} {...form.register("mrp")} />
            </Field>
          </div>
          {loosePaise !== null && factor !== null ? (
            <div className="-mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground" aria-live="polite">
              {pricePaise !== null && pricePaise > 0 ? (
                <span>
                  {perUnitPrice(pricePaise, factor, ownUnit)} in the {lower}; {perUnitPrice(salePricePaise, 1, ownUnit)} loose.
                </span>
              ) : (
                <>
                  <span>
                    {formatQty(factor)} × {rupees(salePricePaise)} = {rupees(loosePaise)} loose.
                  </span>
                  <Button
                    type="button"
                    variant="link"
                    size="xs"
                    className="h-auto px-0"
                    onClick={() => form.setValue("price", paiseToRupees(loosePaise), { shouldDirty: true, shouldValidate: true })}
                  >
                    Use {rupees(loosePaise)}
                  </Button>
                </>
              )}
            </div>
          ) : null}

          <Field label="Barcode" htmlFor="pack_barcode" error={errors.barcode?.message} hint={`Scan the barcode printed on the ${lower}, or leave blank.`}>
            <Input
              id="pack_barcode"
              maxLength={64}
              autoComplete="off"
              className="tabular"
              aria-invalid={!!errors.barcode}
              {...form.register("barcode")}
              onKeyDown={(e) => {
                // Scanners type the code and press Enter: do not save half-filled.
                if (e.key === "Enter") e.preventDefault();
              }}
            />
          </Field>

          <Controller
            control={form.control}
            name="auto_pack"
            render={({ field }) => (
              <div className="flex items-start justify-between gap-3">
                <label htmlFor="pack_auto" className="text-sm">
                  Bill full {plural(lower)} first
                  <span className="block text-xs text-muted-foreground">{autoPackHint(factor, word, ownUnit)}</span>
                </label>
                <Switch id="pack_auto" checked={!!field.value} onCheckedChange={field.onChange} className="mt-0.5" />
              </div>
            )}
          />

          <DialogFooter>
            {pack ? (
              <Button type="button" variant="ghost" className="text-destructive sm:mr-auto" disabled={pending} onClick={remove}>
                <Trash2 aria-hidden /> Remove
              </Button>
            ) : null}
            <Button type="button" variant="outline" disabled={pending} onClick={close}>
              Cancel
            </Button>
            <SubmitButton pending={pending}>{pack ? "Save" : `Add ${lower}`}</SubmitButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
