"use client";

import { useState } from "react";
import { Clock, Pencil, Plus, Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { Field } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { deleteHappyHourAction, saveHappyHourAction } from "@/lib/cafe/actions";
import { DAY_SHORT, WEEK_DAYS, happyHourPrice, ruleActiveAt, ruleSummary, type HappyHourRule } from "@/lib/cafe/happy-hour";
import type { RulePickDish } from "@/lib/cafe/queries";
import { formatPrice } from "@/lib/orders/picker";
import { useAction } from "@/lib/use-action";
import { cn } from "@/lib/utils";

interface Draft {
  id: string | null;
  name: string;
  percent: string;
  starts: string;
  ends: string;
  days: number[];
  dishes: string[];
  sections: string[];
  outletId: string;
  active: boolean;
}

const EMPTY: Draft = { id: null, name: "Happy hour", percent: "25", starts: "16:00", ends: "19:00", days: [...WEEK_DAYS], dishes: [], sections: [], outletId: "", active: true };

function fromRule(r: HappyHourRule): Draft {
  return {
    id: r.id,
    name: r.name,
    percent: String(r.percent_off),
    starts: r.starts_at,
    ends: r.ends_at,
    days: r.days,
    dishes: r.product_ids,
    sections: r.category_ids,
    outletId: r.outlet_id ?? "",
    active: r.is_active,
  };
}

/**
 * Happy hours: time-based prices on chosen dishes or sections. Each KOT line is
 * priced by when its KOT goes to the kitchen and keeps that price, so a bill
 * printed after the happy hour still shows the happy-hour price on those dishes.
 */
export function HappyHourManager({
  rules,
  dishes,
  categories,
  outlets,
  now,
}: {
  rules: HappyHourRule[];
  dishes: RulePickDish[];
  categories: Array<{ id: string; name: string }>;
  outlets: Array<{ id: string; name: string }>;
  /** Server time of the page (ms): "on now" badges without a clock in render. */
  now: number;
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [draft, setDraft] = useState<Draft | null>(null);
  // On/off as last tapped: until the page refreshes the rule still has its old value, and an
  // edit opened in that moment saved it back, switching the happy hour off again (run 3, D03).
  const [switched, setSwitched] = useState<Record<string, boolean>>({});
  const isOn = (r: HappyHourRule) => switched[r.id] ?? r.is_active;
  const [search, setSearch] = useState("");
  const [error, setError] = useState<string | null>(null);
  const dishName = new Map(dishes.map((d) => [d.id, d.name]));
  const sectionName = new Map(categories.map((c) => [c.id, c.name]));

  function save() {
    if (!draft) return;
    setError(null);
    run(
      () =>
        saveHappyHourAction({
          id: draft.id,
          name: draft.name,
          outlet_id: draft.outletId || null,
          percent_off: draft.percent,
          starts_at: draft.starts,
          ends_at: draft.ends,
          days: draft.days,
          product_ids: draft.dishes,
          category_ids: draft.sections,
          is_active: draft.active,
        }),
      {
        success: "Happy hour saved",
        onSuccess: () => {
          setDraft(null);
          router.refresh();
        },
        onError: (e) => setError(e),
        silentError: true,
      },
    );
  }

  function toggle(rule: HappyHourRule, active: boolean) {
    setSwitched((m) => ({ ...m, [rule.id]: active }));
    run(() => saveHappyHourAction({ ...ruleInput(rule), is_active: active }), {
      success: active ? `${rule.name} is on` : `${rule.name} is off`,
      onSuccess: () => router.refresh(),
      onError: () => setSwitched((m) => ({ ...m, [rule.id]: rule.is_active })),
    });
  }

  const shown = search.trim() ? dishes.filter((d) => d.name.toLowerCase().includes(search.trim().toLowerCase())) : dishes;
  const pct = Number(draft?.percent) || 0;

  return (
    <div className="space-y-3">
      <div className="flex justify-end">
        <Button variant="brand" onClick={() => setDraft({ ...EMPTY })}>
          <Plus aria-hidden /> Add happy hour
        </Button>
      </div>
      {rules.length === 0 ? (
        <p className="rounded-xl border border-dashed p-6 text-center text-sm text-muted-foreground">
          No happy hours yet. Add one, like 25 % off starters and mocktails from 4 to 7 pm.
        </p>
      ) : (
        <ul className="divide-y rounded-xl border bg-background">
          {rules.map((r) => {
            const on = ruleActiveAt(r, now);
            const covers = [
              ...r.category_ids.map((id) => sectionName.get(id)).filter(Boolean),
              ...r.product_ids.map((id) => dishName.get(id)).filter(Boolean),
            ];
            return (
              <li key={r.id} className="flex flex-wrap items-center gap-3 px-3 py-3">
                <Clock className="size-5 shrink-0 text-muted-foreground" aria-hidden />
                <div className="min-w-0 flex-1">
                  <p className="font-medium">
                    {r.name}
                    {on ? <span className="ml-2 rounded bg-emerald-100 px-1.5 py-0.5 text-xs font-semibold text-emerald-800">On now</span> : null}
                  </p>
                  <p className="text-sm text-muted-foreground">{ruleSummary(r)}</p>
                  <p className="truncate text-xs text-muted-foreground">
                    {covers.length ? covers.join(", ") : "Nothing picked"}
                    {r.outlet_id ? ` · ${outlets.find((o) => o.id === r.outlet_id)?.name ?? ""}` : ""}
                  </p>
                </div>
                <Switch checked={isOn(r)} disabled={pending} aria-label={`${r.name} on or off`} onCheckedChange={(v) => toggle(r, v)} />
                <Button variant="ghost" size="icon" aria-label={`Change ${r.name}`} onClick={() => setDraft({ ...fromRule(r), active: isOn(r) })}>
                  <Pencil aria-hidden />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={`Delete ${r.name}`}
                  disabled={pending}
                  onClick={() => run(() => deleteHappyHourAction({ id: r.id }), { success: "Happy hour deleted", onSuccess: () => router.refresh() })}
                >
                  <Trash2 aria-hidden />
                </Button>
              </li>
            );
          })}
        </ul>
      )}

      <Dialog open={draft !== null} onOpenChange={(o) => !o && !pending && setDraft(null)}>
        <DialogContent className="max-h-[92dvh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{draft?.id ? "Change happy hour" : "Add a happy hour"}</DialogTitle>
            <DialogDescription>Dishes sent to the kitchen in this window get the lower price, and keep it on the bill.</DialogDescription>
          </DialogHeader>
          {draft ? (
            <div className="grid gap-4">
              <div className="grid grid-cols-[1fr_7rem] gap-3">
                <Field label="Name" htmlFor="hh-name">
                  <Input id="hh-name" value={draft.name} maxLength={60} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
                </Field>
                <Field label="% off" htmlFor="hh-pct">
                  <Input id="hh-pct" inputMode="decimal" value={draft.percent} onChange={(e) => setDraft({ ...draft, percent: e.target.value })} />
                </Field>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <Field label="From" htmlFor="hh-from">
                  <Input id="hh-from" type="time" value={draft.starts} onChange={(e) => setDraft({ ...draft, starts: e.target.value })} />
                </Field>
                <Field label="To" htmlFor="hh-to" hint="Before the start = runs past midnight">
                  <Input id="hh-to" type="time" value={draft.ends} onChange={(e) => setDraft({ ...draft, ends: e.target.value })} />
                </Field>
              </div>
              <div>
                <p className="mb-1.5 text-sm font-medium">Days</p>
                <div className="flex flex-wrap gap-1.5">
                  {WEEK_DAYS.map((d) => {
                    const on = draft.days.includes(d);
                    return (
                      <button
                        key={d}
                        type="button"
                        aria-pressed={on}
                        onClick={() => setDraft({ ...draft, days: on ? draft.days.filter((x) => x !== d) : [...draft.days, d] })}
                        className={cn(
                          "h-10 min-w-12 rounded-lg border px-2 text-sm font-medium outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                          on ? "border-navy bg-navy text-white" : "bg-background hover:bg-muted",
                        )}
                      >
                        {DAY_SHORT[d]}
                      </button>
                    );
                  })}
                </div>
              </div>
              {categories.length > 0 ? (
                <div>
                  <p className="mb-1.5 text-sm font-medium">Whole sections</p>
                  <div className="flex flex-wrap gap-1.5">
                    {categories.map((c) => {
                      const on = draft.sections.includes(c.id);
                      return (
                        <button
                          key={c.id}
                          type="button"
                          aria-pressed={on}
                          onClick={() => setDraft({ ...draft, sections: on ? draft.sections.filter((x) => x !== c.id) : [...draft.sections, c.id] })}
                          className={cn(
                            "h-10 rounded-lg border px-3 text-sm font-medium outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                            on ? "border-navy bg-navy text-white" : "bg-background hover:bg-muted",
                          )}
                        >
                          {c.name}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}
              <div>
                <p className="mb-1.5 text-sm font-medium">Or single dishes ({draft.dishes.length} picked)</p>
                <Input placeholder="Search dishes" value={search} onChange={(e) => setSearch(e.target.value)} className="mb-2" />
                <ul className="max-h-56 divide-y overflow-y-auto rounded-xl border">
                  {shown.slice(0, 200).map((d) => {
                    const on = draft.dishes.includes(d.id);
                    return (
                      <li key={d.id}>
                        <label className="flex min-h-11 cursor-pointer items-center gap-3 px-3 text-sm">
                          <input
                            type="checkbox"
                            className="size-4 accent-[var(--primary)]"
                            checked={on}
                            onChange={() => setDraft({ ...draft, dishes: on ? draft.dishes.filter((x) => x !== d.id) : [...draft.dishes, d.id] })}
                          />
                          <span className="min-w-0 flex-1 truncate">{d.name}</span>
                          <span className="tabular text-muted-foreground">
                            {formatPrice(d.price_paise)}
                            {pct > 0 && pct <= 90 ? ` → ${formatPrice(happyHourPrice(d.price_paise, pct))}` : ""}
                          </span>
                        </label>
                      </li>
                    );
                  })}
                </ul>
              </div>
              {outlets.length > 1 ? (
                <Field label="Outlet" htmlFor="hh-outlet">
                  <select
                    id="hh-outlet"
                    className="h-10 rounded-lg border bg-background px-3 text-sm"
                    value={draft.outletId}
                    onChange={(e) => setDraft({ ...draft, outletId: e.target.value })}
                  >
                    <option value="">Every outlet</option>
                    {outlets.map((o) => (
                      <option key={o.id} value={o.id}>
                        {o.name}
                      </option>
                    ))}
                  </select>
                </Field>
              ) : null}
              {error ? (
                <p className="text-sm text-destructive" role="alert">
                  {error}
                </p>
              ) : null}
            </div>
          ) : null}
          <DialogFooter>
            <Button variant="outline" disabled={pending} onClick={() => setDraft(null)}>
              Cancel
            </Button>
            <Button variant="brand" disabled={pending} onClick={save}>
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function ruleInput(r: HappyHourRule) {
  return {
    id: r.id,
    name: r.name,
    outlet_id: r.outlet_id,
    percent_off: r.percent_off,
    starts_at: r.starts_at,
    ends_at: r.ends_at,
    days: r.days,
    product_ids: r.product_ids,
    category_ids: r.category_ids,
  };
}
