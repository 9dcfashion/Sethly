"use client";

import { useRef, useState } from "react";
import { Loader2, Plus, Search, Tag, X } from "lucide-react";
import { Field, NativeSelect } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { saveClearanceRuleAction, searchClearanceProductsAction } from "@/lib/clearance/actions";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";
import { cn } from "@/lib/utils";

export interface ClearanceRuleValue {
  id: string | null;
  name: string;
  percentOff: string;
  startsAt: string;
  endsAt: string;
  outletId: string;
  products: { id: string; name: string }[];
  categoryIds: string[];
}

const NEW_RULE: ClearanceRuleValue = {
  id: null,
  name: "Night clearance",
  percentOff: "50",
  startsAt: "20:30",
  endsAt: "23:59",
  outletId: "",
  products: [],
  categoryIds: [],
};

/**
 * Set once: "from 8:30 pm, 50 % off these items". The till applies it by
 * itself; the bill line says "Clearance 50% off".
 */
export function ClearanceRuleDialog({
  rule,
  outlets,
  categories,
}: {
  rule?: ClearanceRuleValue;
  outlets: { id: string; name: string }[];
  categories: { id: string; name: string }[];
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState<ClearanceRuleValue>(rule ?? NEW_RULE);
  const [errors, setErrors] = useState<Record<string, string[]>>({});
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<{ id: string; name: string }[]>([]);
  const seq = useRef(0);

  const set = <K extends keyof ClearanceRuleValue>(key: K, v: ClearanceRuleValue[K]) => setValue((cur) => ({ ...cur, [key]: v }));

  async function search(text: string) {
    setQuery(text);
    const n = ++seq.current;
    if (text.trim().length < 2) {
      setResults([]);
      return;
    }
    const r = await searchClearanceProductsAction({ q: text }).catch(() => null);
    if (n !== seq.current) return;
    setResults(r && r.ok ? r.data.filter((p) => !value.products.some((x) => x.id === p.id)) : []);
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setValue(rule ?? NEW_RULE);
          setErrors({});
        }
      }}
    >
      <DialogTrigger asChild>
        {rule ? (
          <Button variant="outline" size="sm">
            Edit
          </Button>
        ) : (
          <Button>
            <Plus aria-hidden /> New clearance rule
          </Button>
        )}
      </DialogTrigger>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{rule ? "Change clearance rule" : "New clearance rule"}</DialogTitle>
          <DialogDescription>From the time you pick, these items sell at the % off on every bill, by themselves.</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            run(
              () =>
                saveClearanceRuleAction({
                  id: value.id,
                  name: value.name,
                  percent_off: value.percentOff,
                  starts_at: value.startsAt,
                  ends_at: value.endsAt,
                  outlet_id: value.outletId || null,
                  product_ids: value.products.map((p) => p.id),
                  category_ids: value.categoryIds,
                }),
              {
                success: "Clearance rule saved",
                onSuccess: () => {
                  setOpen(false);
                  router.refresh();
                },
                onError: (_m, fe) => setErrors(fe ?? {}),
              },
            );
          }}
        >
          <Field label="Name" htmlFor="cr-name" error={errors.name?.[0]}>
            <Input id="cr-name" value={value.name} onChange={(e) => set("name", e.target.value)} maxLength={60} className="h-11" />
          </Field>
          <Field label="% off" htmlFor="cr-pct" error={errors.percent_off?.[0]}>
            <div className="flex flex-wrap items-center gap-1.5">
              {["20", "30", "50"].map((p) => (
                <button
                  key={p}
                  type="button"
                  aria-pressed={value.percentOff === p}
                  onClick={() => set("percentOff", p)}
                  className={cn(
                    "min-h-11 rounded-lg border px-4 text-sm",
                    value.percentOff === p ? "border-primary bg-primary/10 font-medium text-primary" : "bg-background text-muted-foreground hover:bg-muted",
                  )}
                >
                  {p}%
                </button>
              ))}
              <Input id="cr-pct" value={value.percentOff} onChange={(e) => set("percentOff", e.target.value.replace(/[^\d.]/g, ""))} inputMode="decimal" className="tabular h-11 w-24" aria-label="Other % off" />
            </div>
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="From" htmlFor="cr-from" error={errors.starts_at?.[0]}>
              <Input id="cr-from" type="time" value={value.startsAt} onChange={(e) => set("startsAt", e.target.value)} className="h-11" />
            </Field>
            <Field label="Until" htmlFor="cr-to" error={errors.ends_at?.[0]}>
              <Input id="cr-to" type="time" value={value.endsAt} onChange={(e) => set("endsAt", e.target.value)} className="h-11" />
            </Field>
          </div>
          {outlets.length > 1 ? (
            <Field label="Where" htmlFor="cr-outlet">
              <NativeSelect id="cr-outlet" value={value.outletId} onChange={(e) => set("outletId", e.target.value)} className="h-11">
                <option value="">Every outlet</option>
                {outlets.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.name}
                  </option>
                ))}
              </NativeSelect>
            </Field>
          ) : null}
          {categories.length > 0 ? (
            <fieldset>
              <legend className="mb-1.5 text-sm font-medium">Whole categories</legend>
              <div className="flex flex-wrap gap-1.5">
                {categories.map((c) => {
                  const on = value.categoryIds.includes(c.id);
                  return (
                    <button
                      key={c.id}
                      type="button"
                      aria-pressed={on}
                      onClick={() => set("categoryIds", on ? value.categoryIds.filter((x) => x !== c.id) : [...value.categoryIds, c.id])}
                      className={cn(
                        "min-h-10 rounded-lg border px-3 text-sm",
                        on ? "border-primary bg-primary/10 font-medium text-primary" : "bg-background text-muted-foreground hover:bg-muted",
                      )}
                    >
                      {c.name}
                    </button>
                  );
                })}
              </div>
            </fieldset>
          ) : null}
          <div>
            <p className="mb-1.5 text-sm font-medium">Items</p>
            {value.products.length > 0 ? (
              <ul className="mb-2 flex flex-wrap gap-1.5">
                {value.products.map((p) => (
                  <li key={p.id} className="flex items-center gap-1 rounded-lg border bg-muted/40 py-1 pr-1 pl-2.5 text-sm">
                    {p.name}
                    <button type="button" className="rounded p-1 hover:bg-muted" aria-label={`Remove ${p.name}`} onClick={() => set("products", value.products.filter((x) => x.id !== p.id))}>
                      <X className="size-3.5" aria-hidden />
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
              <Input value={query} onChange={(e) => void search(e.target.value)} placeholder="Add an item: croissant, puff…" className="h-11 pl-9" aria-label="Add an item" />
              {results.length > 0 ? (
                <ul className="absolute inset-x-0 top-full z-10 mt-1 overflow-hidden rounded-xl border bg-popover shadow-md">
                  {results.map((p) => (
                    <li key={p.id}>
                      <button
                        type="button"
                        className="flex min-h-11 w-full items-center px-3 text-left text-sm hover:bg-muted"
                        onClick={() => {
                          set("products", [...value.products, p]);
                          setQuery("");
                          setResults([]);
                        }}
                      >
                        {p.name}
                      </button>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
            {errors.product_ids?.[0] ? <p className="mt-1 text-xs text-destructive">{errors.product_ids[0]}</p> : null}
          </div>
          <Button type="submit" className="h-11" disabled={pending}>
            {pending ? <Loader2 className="animate-spin" aria-hidden /> : <Tag aria-hidden />}
            Save rule
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}
