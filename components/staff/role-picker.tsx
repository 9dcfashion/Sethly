"use client";

import { Plus } from "lucide-react";
import { Input } from "@/components/ui/input";
import {
  ACCESS_LEVELS,
  OTHER_ROLE,
  PRESET_PREFIX,
  ROLE_PRESETS,
  SYSTEM_ROLE_SUMMARY,
} from "@/lib/staff/role-presets";
import { cn } from "@/lib/utils";

export interface PickerRole {
  id: string;
  name: string;
  system_key: string | null;
}

export interface RoleValue {
  role_id: string;
  role_name?: string | null;
  role_access?: string | null;
}

const SHOP_ONLY = new Set(["dispatch"]);
const FOOD_ONLY = new Set(["captain", "kitchen"]);

/**
 * Pick a role as small cards that say what each one can do, instead of a long
 * dropdown. Besides the business's roles it offers ready-made ones (Salesperson,
 * Store keeper, Accountant) and "Other", where any title can be typed with one
 * of four access levels. New ones are created when the invite is sent.
 */
export function RolePicker({
  roles,
  food,
  shop = true,
  value,
  onChange,
  errors,
  idPrefix = "role",
}: {
  roles: PickerRole[];
  /** The business serves food (show Captain and Kitchen). */
  food: boolean;
  /** The business has a shop counter (show Dispatch and Salesperson). */
  shop?: boolean;
  value: RoleValue;
  onChange: (next: RoleValue) => void;
  errors?: { role_id?: string; role_name?: string; role_access?: string };
  idPrefix?: string;
}) {
  const taken = new Set(roles.map((r) => r.name.trim().toLowerCase()));
  const builtIn = roles.filter(
    (r) =>
      r.system_key &&
      (food || !FOOD_ONLY.has(r.system_key)) &&
      (shop || !SHOP_ONLY.has(r.system_key)),
  );
  const custom = roles.filter((r) => !r.system_key);
  const presets = ROLE_PRESETS.filter(
    (p) =>
      !taken.has(p.name.toLowerCase()) && (p.for === "all" || (p.for === "shop" ? shop : food)),
  );

  const cards: Array<{ key: string; name: string; summary: string }> = [
    ...builtIn.map((r) => ({
      key: r.id,
      name: r.name,
      summary: SYSTEM_ROLE_SUMMARY[r.system_key!] ?? "",
    })),
    ...custom.map((r) => ({
      key: r.id,
      name: r.name,
      summary: "Your own role. Edit it under Staff → Roles.",
    })),
    ...presets.map((p) => ({ key: `${PRESET_PREFIX}${p.key}`, name: p.name, summary: p.summary })),
  ];
  const other = value.role_id === OTHER_ROLE;

  return (
    <fieldset>
      <legend className="mb-1.5 text-sm font-medium">Role</legend>
      <div role="radiogroup" className="grid gap-2 sm:grid-cols-2">
        {cards.map((c) => (
          <button
            key={c.key}
            type="button"
            role="radio"
            aria-checked={value.role_id === c.key}
            onClick={() => onChange({ role_id: c.key, role_name: "", role_access: "" })}
            className="bg-card hover:bg-muted/60 aria-checked:border-primary aria-checked:bg-primary/5 rounded-xl border p-2.5 text-left text-sm transition-colors"
          >
            <span className="block font-medium">{c.name}</span>
            <span className="text-muted-foreground mt-0.5 line-clamp-2 block text-xs">
              {c.summary}
            </span>
          </button>
        ))}
        <button
          type="button"
          role="radio"
          aria-checked={other}
          onClick={() =>
            onChange({
              role_id: OTHER_ROLE,
              role_name: value.role_name ?? "",
              role_access: value.role_access || "billing",
            })
          }
          className="bg-card hover:bg-muted/60 aria-checked:border-primary aria-checked:bg-primary/5 flex items-center gap-2 rounded-xl border border-dashed p-2.5 text-left text-sm transition-colors aria-checked:border-solid"
        >
          <Plus className="text-primary size-4 shrink-0" aria-hidden />
          <span>
            <span className="block font-medium">Other role</span>
            <span className="text-muted-foreground block text-xs">
              Tailor, supervisor, delivery… type any
            </span>
          </span>
        </button>
      </div>
      {errors?.role_id ? (
        <p className="text-destructive mt-1.5 text-xs" role="alert">
          {errors.role_id}
        </p>
      ) : null}

      {other ? (
        <div className="bg-muted/30 mt-3 grid gap-3 rounded-xl border p-3">
          <div className="grid gap-1.5">
            <label htmlFor={`${idPrefix}-name`} className="text-sm font-medium">
              Role title
            </label>
            <Input
              id={`${idPrefix}-name`}
              autoFocus
              maxLength={60}
              placeholder="e.g. Tailor, Supervisor, Delivery"
              value={value.role_name ?? ""}
              aria-invalid={!!errors?.role_name}
              onChange={(e) => onChange({ ...value, role_name: e.target.value })}
            />
            {errors?.role_name ? (
              <p className="text-destructive text-xs" role="alert">
                {errors.role_name}
              </p>
            ) : null}
          </div>
          <div>
            <p className="mb-1.5 text-sm font-medium">What can they do?</p>
            <div role="radiogroup" className="grid gap-2 sm:grid-cols-2">
              {ACCESS_LEVELS.map((a) => (
                <button
                  key={a.key}
                  type="button"
                  role="radio"
                  aria-checked={value.role_access === a.key}
                  onClick={() => onChange({ ...value, role_access: a.key })}
                  className={cn(
                    "bg-background hover:bg-muted/60 rounded-lg border px-2.5 py-2 text-left text-sm transition-colors",
                    "aria-checked:border-primary aria-checked:bg-primary/5",
                  )}
                >
                  <span className="block font-medium">{a.label}</span>
                  <span className="text-muted-foreground block text-xs">{a.summary}</span>
                </button>
              ))}
            </div>
            {errors?.role_access ? (
              <p className="text-destructive mt-1.5 text-xs" role="alert">
                {errors.role_access}
              </p>
            ) : null}
            <p className="text-muted-foreground mt-2 text-xs">
              Fine-tune exactly what they can do later under Staff → Roles.
            </p>
          </div>
        </div>
      ) : null}
    </fieldset>
  );
}
