"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { Controller, useForm, useWatch } from "react-hook-form";
import { ArrowLeft, Bike, ShoppingBag, UtensilsCrossed, type LucideIcon } from "lucide-react";
import { applyFieldErrors } from "@/components/parties/form-utils";
import { Field, NativeSelect } from "@/components/shared/field";
import { SubmitButton } from "@/components/shared/submit-button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { normaliseMobile } from "@/lib/gst";
import { lookupRepeatGuestAction } from "@/lib/orders/actions";
import { buildOpenOrderInput, newOrderFormSchema, type NewOrderFormData, type NewOrderFormInput } from "@/lib/orders/new-order";
import { newClientUuid } from "@/lib/pos/uuid";
import { openOrderAction } from "@/lib/restaurant/actions";
import { ORDER_TYPE } from "@/lib/restaurant/labels";
import type { OrderType } from "@/lib/restaurant/types";
import { useAppRouter } from "@/lib/use-app-router";
import { cn } from "@/lib/utils";
import { OfflineBanner } from "./offline-banner";
import { useOnline } from "./use-live";
import { useOrderAction } from "./use-order-action";

export interface NewOrderTable {
  id: string;
  name: string;
  area: string | null;
  seats: number;
  /** The running order at this table, or null when it is free. */
  busyWith: number | null;
}

const TYPE_ICONS: Record<OrderType, LucideIcon> = { dine_in: UtensilsCrossed, takeaway: ShoppingBag, delivery: Bike };
const TYPES: OrderType[] = ["dine_in", "takeaway", "delivery"];

/** Tables by area for the select (areas in floor order, tables without one last). */
function tablesByArea(tables: readonly NewOrderTable[]): Array<{ area: string | null; tables: NewOrderTable[] }> {
  const groups: Array<{ area: string | null; tables: NewOrderTable[] }> = [];
  for (const t of tables) {
    let group = groups.find((g) => g.area === t.area);
    if (!group) {
      group = { area: t.area, tables: [] };
      groups.push(group);
    }
    group.tables.push(t);
  }
  return groups.sort((a, b) => (a.area === null ? 1 : 0) - (b.area === null ? 1 : 0));
}

/** /app/orders/new: start an order with its details, then add dishes on the order screen. */
export function NewOrderForm({
  outletId,
  tables,
  defaults,
}: {
  outletId: string;
  tables: NewOrderTable[];
  defaults: { order_type: OrderType; table_id: string | null; phone_order: boolean };
}) {
  const router = useAppRouter();
  const online = useOnline();
  const { run, pending } = useOrderAction();
  // One request id per form: a double tap or a retry after a lost reply opens the same order.
  const requestId = useRef<string | null>(null);

  const form = useForm<NewOrderFormInput, unknown, NewOrderFormData>({
    resolver: zodResolver(newOrderFormSchema),
    defaultValues: {
      order_type: defaults.order_type,
      table_id: defaults.table_id ?? "",
      guests: "",
      customer_name: "",
      customer_phone: "",
      delivery_address: "",
      note: "",
      phone_order: defaults.phone_order,
    },
  });
  const { errors } = form.formState;
  // A regular calling again: fill the name and last address once a known mobile number is typed.
  const [repeatNote, setRepeatNote] = useState<string | null>(null);
  const lookedUp = useRef<string | null>(null);
  async function fillRepeatGuest(typed: string) {
    const phone = normaliseMobile(typed);
    if (!phone || lookedUp.current === phone) return;
    lookedUp.current = phone;
    const result = await lookupRepeatGuestAction({ outlet_id: outletId, phone });
    if (!result.ok || !result.data || lookedUp.current !== phone) return;
    const { name, address } = result.data;
    const filled: string[] = [];
    if (name && !(form.getValues("customer_name") ?? "").trim()) {
      form.setValue("customer_name", name, { shouldDirty: true });
      filled.push("name");
    }
    if (address && !(form.getValues("delivery_address") ?? "").trim()) {
      form.setValue("delivery_address", address, { shouldDirty: true });
      filled.push("last address");
    }
    setRepeatNote(filled.length > 0 ? `Ordered before: ${filled.join(" and ")} filled in. Check before you start.` : null);
  }
  const orderType = useWatch({ control: form.control, name: "order_type" });
  const groups = tablesByArea(tables);

  function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    void form.handleSubmit((values) => {
      requestId.current ??= newClientUuid();
      const input = buildOpenOrderInput(values, { outletId, clientUuid: requestId.current });
      run(() => openOrderAction(input), {
        onSuccess: (order) => router.replace(`/app/orders/${order.id}`),
        onError: (_error, fieldErrors) => applyFieldErrors(form.setError, fieldErrors),
      });
    })(event);
  }

  return (
    <div className="mx-auto w-full max-w-xl p-3 pb-10 sm:p-4">
      <div className="mb-3 flex items-center gap-2">
        <Link
          href="/app/orders"
          aria-label="Back to orders"
          className="inline-flex size-10 items-center justify-center rounded-lg text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          <ArrowLeft className="size-5" aria-hidden />
        </Link>
        <h1 className="text-[22px] font-bold sm:text-2xl">New order</h1>
      </div>
      <OfflineBanner online={online} className="mb-3" />

      <form noValidate onSubmit={onSubmit} className="grid gap-4 rounded-2xl border bg-card p-4 sm:p-5">
        <Controller
          control={form.control}
          name="order_type"
          render={({ field }) => (
            <div role="radiogroup" aria-label="Order type" className="grid grid-cols-3 gap-2">
              {TYPES.map((t) => {
                const Icon = TYPE_ICONS[t];
                const active = field.value === t;
                return (
                  <button
                    key={t}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => {
                      field.onChange(t);
                      if (t === "delivery") form.setValue("phone_order", true);
                      // Guests are asked for dine-in only: a hidden, half-typed number must not block the form.
                      if (t !== "dine_in") {
                        form.setValue("guests", "");
                        form.clearErrors("guests");
                      }
                    }}
                    className={cn(
                      "flex h-16 flex-col items-center justify-center gap-1 rounded-xl border text-sm font-semibold outline-none transition-colors focus-visible:ring-3 focus-visible:ring-ring/50",
                      active ? "border-navy bg-navy text-white" : "bg-background hover:bg-muted",
                    )}
                  >
                    <Icon className="size-5" aria-hidden />
                    {ORDER_TYPE[t].label}
                  </button>
                );
              })}
            </div>
          )}
        />

        {orderType === "dine_in" ? (
          <div className="grid grid-cols-[minmax(0,1fr)_7rem] gap-3">
            <Field label="Table" htmlFor="order-table" error={errors.table_id?.message} hint={tables.length === 0 ? "No tables set up yet" : undefined}>
              <NativeSelect id="order-table" className="h-11" {...form.register("table_id")}>
                <option value="">No table</option>
                {groups.map((g) => {
                  const options = g.tables.map((t) => (
                    <option key={t.id} value={t.id} disabled={t.busyWith !== null}>
                      {t.name}
                      {t.busyWith !== null ? ` (busy, #${t.busyWith})` : ` (${t.seats} seats)`}
                    </option>
                  ));
                  return g.area ? (
                    <optgroup key={g.area} label={g.area}>
                      {options}
                    </optgroup>
                  ) : (
                    options
                  );
                })}
              </NativeSelect>
            </Field>
            <Field label="Guests" htmlFor="order-guests" error={errors.guests?.message}>
              <Input id="order-guests" inputMode="numeric" maxLength={2} className="h-11 text-base" aria-invalid={!!errors.guests} {...form.register("guests")} />
            </Field>
          </div>
        ) : null}

        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Guest mobile" htmlFor="order-phone" error={errors.customer_phone?.message}>
            <Input
              id="order-phone"
              type="tel"
              inputMode="tel"
              autoComplete="off"
              placeholder="98765 43210"
              className="h-11 text-base"
              aria-invalid={!!errors.customer_phone}
              {...form.register("customer_phone")}
              onInput={(e) => void fillRepeatGuest(e.currentTarget.value)}
            />
            {repeatNote ? (
              <p className="mt-1 text-xs text-emerald-700" role="status">
                {repeatNote}
              </p>
            ) : null}
          </Field>
          <Field label="Guest name" htmlFor="order-name" error={errors.customer_name?.message}>
            <Input id="order-name" autoComplete="off" maxLength={100} className="h-11 text-base" aria-invalid={!!errors.customer_name} {...form.register("customer_name")} />
          </Field>
        </div>

        {orderType === "delivery" ? (
          <Field label="Delivery address" htmlFor="order-address" required error={errors.delivery_address?.message}>
            <Textarea id="order-address" rows={3} maxLength={400} aria-invalid={!!errors.delivery_address} {...form.register("delivery_address")} />
          </Field>
        ) : null}

        <Field label="Note for the order" htmlFor="order-note" error={errors.note?.message} hint="Shown on the order and every KOT, e.g. 'Pack separately'.">
          <Textarea id="order-note" rows={2} maxLength={300} {...form.register("note")} />
        </Field>

        <Controller
          control={form.control}
          name="phone_order"
          render={({ field }) => (
            <label htmlFor="order-phone-order" className="flex min-h-11 cursor-pointer items-center justify-between gap-3 rounded-xl border bg-background px-3">
              <span className="text-sm font-medium">Order taken on the phone</span>
              <Switch id="order-phone-order" checked={!!field.value} onCheckedChange={field.onChange} />
            </label>
          )}
        />

        <SubmitButton size="lg" variant="brand" className="h-12 text-base" pending={pending} pendingText="Starting…" disabled={!online}>
          Start order and add dishes
        </SubmitButton>
      </form>
    </div>
  );
}
