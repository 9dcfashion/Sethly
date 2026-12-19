"use client";

import { useEffect, useRef, useState } from "react";
import { Building2, Check } from "lucide-react";
import { Input } from "@/components/ui/input";
import { normaliseGstin, stateName, validateGstin } from "@/lib/gst";
import { findCompaniesAction } from "@/lib/table-bills/actions";
import { companyBillSchema, companyLabel, type CompanyBillInput, type SavedCompany } from "@/lib/table-bills/company";
import { cn } from "@/lib/utils";

/** What the cashier has typed for a company bill. */
export interface CompanyDraft {
  on: boolean;
  customerId: string | null;
  gstin: string;
  name: string;
  address: string;
}

export function emptyCompany(): CompanyDraft {
  return { on: false, customerId: null, gstin: "", name: "", address: "" };
}

/** The action input for the company, or null when it is not a company bill. */
export function companyInput(draft: CompanyDraft): CompanyBillInput | null {
  if (!draft.on) return null;
  return { customer_id: draft.customerId, gstin: draft.gstin, name: draft.name, address: draft.address };
}

/** Why the company details cannot be used yet, or null. */
export function companyProblem(draft: CompanyDraft): string | null {
  if (!draft.on) return null;
  const parsed = companyBillSchema.safeParse(companyInput(draft));
  return parsed.success ? null : (parsed.error.issues[0]?.message ?? "Check the company's details");
}

/**
 * "GST bill for a company" on the payment screen: GSTIN, name and address on
 * the invoice. Typing a few letters of the name or GSTIN offers companies saved
 * before (one tap fills everything). The tax stays CGST + SGST even for a
 * GSTIN from another state: restaurant service is taxed where it is served.
 */
export function CompanyBillFields({
  value,
  onChange,
  sellerState,
}: {
  value: CompanyDraft;
  onChange: (next: CompanyDraft) => void;
  /** The outlet's state code, to explain the tax for another state's GSTIN. */
  sellerState: string | null;
}) {
  const [matches, setMatches] = useState<SavedCompany[]>([]);
  const [query, setQueryText] = useState("");
  const ticket = useRef(0);
  const setQuery = (text: string) => {
    setQueryText(text);
    if (text.trim().length < 2) setMatches([]);
  };

  useEffect(() => {
    const text = query.trim();
    if (!value.on || text.length < 2 || value.customerId) return;
    const mine = ++ticket.current;
    const timer = setTimeout(async () => {
      const result = await findCompaniesAction({ query: text }).catch(() => null);
      if (mine === ticket.current) setMatches(result && result.ok ? result.data : []);
    }, 300);
    return () => clearTimeout(timer);
  }, [query, value.on, value.customerId]);

  const gstin = validateGstin(value.gstin);
  const typedGstin = value.gstin.trim() !== "";
  const otherState = gstin.valid && sellerState && gstin.stateCode !== sellerState;
  const set = (patch: Partial<CompanyDraft>) => onChange({ ...value, ...patch });

  return (
    <div className="mt-2 grid gap-2">
      <label className="flex min-h-11 cursor-pointer items-start gap-3 py-1.5">
        <input
          type="checkbox"
          className="mt-0.5 size-5 shrink-0 accent-[var(--primary)]"
          checked={value.on}
          onChange={(e) => {
            set({ on: e.target.checked });
            setMatches([]);
          }}
        />
        <span className="min-w-0">
          <span className="flex items-center gap-1.5 text-sm font-medium">
            <Building2 className="size-4" aria-hidden /> GST bill for a company
          </span>
          <span className="block text-xs text-muted-foreground">The company&apos;s name, GSTIN and address go on the bill.</span>
        </span>
      </label>

      {value.on ? (
        <div className="grid gap-3 rounded-lg border bg-muted/30 p-3">
          <div className="grid gap-1.5">
            <label htmlFor="company-gstin" className="text-sm font-medium">
              Company GSTIN
            </label>
            <Input
              id="company-gstin"
              autoComplete="off"
              autoCapitalize="characters"
              maxLength={15}
              placeholder="27ABCDE1234F1Z5"
              className="tabular h-11 uppercase"
              value={value.gstin}
              aria-invalid={typedGstin && value.gstin.length >= 15 && !gstin.valid ? true : undefined}
              onChange={(e) => {
                const next = normaliseGstin(e.target.value).slice(0, 15);
                set({ gstin: next, customerId: null });
                setQuery(next);
              }}
            />
            {typedGstin && value.gstin.length >= 15 && !gstin.valid ? (
              <p className="text-xs text-destructive">{gstin.message}</p>
            ) : gstin.valid ? (
              <p className="flex items-center gap-1 text-xs text-emerald-700">
                <Check className="size-3.5" aria-hidden />
                {stateName(gstin.stateCode)}
                {otherState ? " · still CGST + SGST: food is taxed where it is served" : ""}
              </p>
            ) : null}
          </div>

          <div className="grid gap-1.5">
            <label htmlFor="company-name" className="text-sm font-medium">
              Company name
            </label>
            <Input
              id="company-name"
              autoComplete="off"
              maxLength={150}
              placeholder="As on the GST registration"
              className="h-11"
              value={value.name}
              onChange={(e) => {
                set({ name: e.target.value, customerId: null });
                setQuery(e.target.value);
              }}
            />
          </div>

          {matches.length > 0 && !value.customerId ? (
            <ul className="divide-y overflow-hidden rounded-lg border bg-card" aria-label="Companies saved before">
              {matches.map((m) => (
                <li key={m.id}>
                  <button
                    type="button"
                    className="flex min-h-11 w-full flex-col items-start px-3 py-2 text-left text-sm hover:bg-muted"
                    onClick={() => {
                      onChange({ ...value, customerId: m.id, gstin: m.gstin, name: m.name, address: m.address ?? value.address });
                      setMatches([]);
                    }}
                  >
                    <span className="font-medium">{companyLabel(m)}</span>
                    {m.address ? <span className="text-xs text-muted-foreground">{m.address}</span> : null}
                  </button>
                </li>
              ))}
            </ul>
          ) : null}

          <div className="grid gap-1.5">
            <label htmlFor="company-address" className="text-sm font-medium">
              Company address
            </label>
            <Input
              id="company-address"
              autoComplete="off"
              maxLength={400}
              placeholder="Building, street, city"
              className={cn("h-11")}
              value={value.address}
              onChange={(e) => set({ address: e.target.value })}
            />
          </div>
          {value.customerId ? <p className="text-xs text-muted-foreground">Saved before: filled in.</p> : null}
        </div>
      ) : null}
    </div>
  );
}
