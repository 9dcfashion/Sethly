"use client";

import { useState } from "react";
import { BedDouble, Loader2 } from "lucide-react";
import { Field, MoneyInput } from "@/components/shared/field";
import { StateSelect } from "@/components/shared/state-select";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { checkInAction, updateFolioAction } from "@/lib/folio/actions";
import { roomGstLabel } from "@/lib/folio/money";
import { normaliseGstin } from "@/lib/gst";
import { paiseToRupees, rupeesToPaise } from "@/lib/money";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";
import { cn } from "@/lib/utils";

/** A room seen before (from earlier stays): tap it to fill the room and its last price. */
export interface KnownRoom {
  roomNo: string;
  lastRatePaise: number;
}

export interface StayDefaults {
  folioId: string;
  roomNo: string;
  guestName: string;
  guestPhone: string | null;
  guestGstin: string | null;
  guestCompany: string | null;
  guestAddress: string | null;
  guestStateCode: string | null;
  nightlyRatePaise: number;
  expectedCheckOut: string | null;
  notes: string | null;
}

function digits(phone: string | null): string {
  return (phone ?? "").replace(/\D/g, "").slice(-10);
}

/**
 * Check a guest in (one form, one tap to save), or change a stay while the guest is in.
 * Only the room, the guest's name and the price per night are needed; the GST bill for a
 * company and the address (needed on a bill of ₹50,000 or more) are one tap away.
 */
export function StayFormDialog({
  open,
  onOpenChange,
  outletId,
  stay,
  freeRooms = [],
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  outletId: string;
  /** Present: change this stay. Absent: check a new guest in. */
  stay?: StayDefaults;
  freeRooms?: KnownRoom[];
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [room, setRoom] = useState(stay?.roomNo ?? "");
  const [name, setName] = useState(stay?.guestName ?? "");
  const [phone, setPhone] = useState(digits(stay?.guestPhone ?? null));
  const [rate, setRate] = useState(stay ? paiseToRupees(stay.nightlyRatePaise) : "");
  const [checkOut, setCheckOut] = useState(stay?.expectedCheckOut ?? "");
  const [company, setCompany] = useState(!!stay?.guestGstin);
  const [gstin, setGstin] = useState(stay?.guestGstin ?? "");
  const [companyName, setCompanyName] = useState(stay?.guestCompany ?? "");
  const [more, setMore] = useState(!!(stay?.guestAddress || stay?.guestStateCode));
  const [address, setAddress] = useState(stay?.guestAddress ?? "");
  const [stateCode, setStateCode] = useState(stay?.guestStateCode ?? "");
  const [notes, setNotes] = useState(stay?.notes ?? "");
  const [errors, setErrors] = useState<Record<string, string>>({});

  const ratePaise = rate.trim() === "" ? null : rupeesToPaise(rate);

  function submit() {
    const next: Record<string, string> = {};
    if (!room.trim()) next.room_no = "Enter the room number";
    if (!name.trim()) next.guest_name = "Enter the guest's name";
    if (phone && phone.length !== 10) next.guest_phone = "Enter a 10-digit mobile number, or leave it blank";
    if (ratePaise === null || ratePaise <= 0) next.nightly_rate_paise = "Enter the room price per night";
    if (company && !gstin.trim()) next.guest_gstin = "Enter the company's GSTIN";
    if (company && !companyName.trim()) next.guest_company = "Enter the company name";
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    const fields = {
      room_no: room.trim(),
      guest_name: name.trim(),
      guest_phone: phone || null,
      guest_gstin: company ? normaliseGstin(gstin) : null,
      guest_company: company ? companyName.trim() : null,
      guest_address: address.trim() || null,
      guest_state_code: stateCode || null,
      nightly_rate_paise: ratePaise!,
      expected_check_out: checkOut || null,
      notes: notes.trim() || null,
    };
    const onError = (_: string, fieldErrors?: Record<string, string[]>) => {
      if (fieldErrors) setErrors(Object.fromEntries(Object.entries(fieldErrors).map(([k, v]) => [k, v[0] ?? ""])));
    };
    if (stay) {
      run(() => updateFolioAction({ ...fields, folio_id: stay.folioId }), {
        success: `Room ${fields.room_no.toUpperCase()} updated`,
        onSuccess: () => {
          onOpenChange(false);
          router.refresh();
        },
        onError,
      });
    } else {
      run(() => checkInAction({ ...fields, outlet_id: outletId }), {
        success: (d) => `Room ${d.roomNo}: ${fields.guest_name} checked in`,
        onSuccess: () => {
          onOpenChange(false);
          router.refresh();
        },
        onError,
      });
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[92dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{stay ? `Change stay · Room ${stay.roomNo}` : "Check a guest in"}</DialogTitle>
          <DialogDescription>
            {stay ? "Room, price per night and the guest's details. Bills already made stay as they are." : "Room service can then be charged to the room and paid at check-out."}
          </DialogDescription>
        </DialogHeader>
        <form
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
          className="grid gap-4"
        >
          <fieldset disabled={pending} className="grid gap-4">
            {!stay && freeRooms.length > 0 ? (
              <div className="flex flex-wrap gap-1.5" role="group" aria-label="Rooms used before">
                {freeRooms.map((r) => (
                  <Button
                    key={r.roomNo}
                    type="button"
                    size="sm"
                    variant={room.toUpperCase() === r.roomNo ? "default" : "outline"}
                    onClick={() => {
                      setRoom(r.roomNo);
                      setRate(paiseToRupees(r.lastRatePaise));
                    }}
                  >
                    {r.roomNo}
                  </Button>
                ))}
              </div>
            ) : null}
            <div className="grid grid-cols-2 gap-3">
              <Field label="Room" htmlFor="stay-room" required error={errors.room_no}>
                <Input id="stay-room" autoFocus={!stay} autoComplete="off" maxLength={20} value={room} onChange={(e) => setRoom(e.target.value)} className="h-11" />
              </Field>
              <Field label="Price per night (+ GST)" htmlFor="stay-rate" required error={errors.nightly_rate_paise} hint={ratePaise ? roomGstLabel(ratePaise) : undefined}>
                <MoneyInput id="stay-rate" value={rate} onChange={(e) => setRate(e.target.value)} className="h-11" />
              </Field>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Guest's name" htmlFor="stay-name" required error={errors.guest_name}>
                <Input id="stay-name" autoComplete="off" maxLength={100} value={name} onChange={(e) => setName(e.target.value)} className="h-11" />
              </Field>
              <Field label="Mobile (optional)" htmlFor="stay-phone" error={errors.guest_phone}>
                <div className="relative">
                  <span className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-sm text-muted-foreground">+91</span>
                  <Input
                    id="stay-phone"
                    type="tel"
                    inputMode="numeric"
                    autoComplete="off"
                    className="tabular h-11 pl-11"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value.replace(/\D/g, "").slice(-10))}
                  />
                </div>
              </Field>
            </div>
            <Field label="Check-out date (optional)" htmlFor="stay-out">
              <Input id="stay-out" type="date" value={checkOut} onChange={(e) => setCheckOut(e.target.value)} className="h-11" />
            </Field>

            <label className="flex min-h-11 cursor-pointer items-start gap-3">
              <input type="checkbox" className="mt-0.5 size-5 accent-[var(--primary)]" checked={company} onChange={(e) => setCompany(e.target.checked)} />
              <span className="grid">
                <span className="text-sm font-medium">GST bill for a company</span>
                <span className="text-xs text-muted-foreground">The room bill goes in the company&apos;s name with its GSTIN.</span>
              </span>
            </label>
            {company ? (
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Company GSTIN" htmlFor="stay-gstin" required error={errors.guest_gstin}>
                  <Input id="stay-gstin" autoComplete="off" maxLength={15} value={gstin} onChange={(e) => setGstin(e.target.value.toUpperCase())} className="tabular h-11" />
                </Field>
                <Field label="Company name" htmlFor="stay-company" required error={errors.guest_company}>
                  <Input id="stay-company" autoComplete="off" maxLength={150} value={companyName} onChange={(e) => setCompanyName(e.target.value)} className="h-11" />
                </Field>
              </div>
            ) : null}

            {more ? (
              <div className="grid gap-3">
                <Field label="Address" htmlFor="stay-address" hint="Needed on a bill of ₹50,000 or more.">
                  <Input id="stay-address" autoComplete="off" maxLength={300} value={address} onChange={(e) => setAddress(e.target.value)} className="h-11" />
                </Field>
                <Field label="State" htmlFor="stay-state">
                  <StateSelect id="stay-state" value={stateCode} onChange={(e) => setStateCode(e.target.value)} />
                </Field>
                <Field label="Note (optional)" htmlFor="stay-notes">
                  <Input id="stay-notes" autoComplete="off" maxLength={500} value={notes} onChange={(e) => setNotes(e.target.value)} className="h-11" />
                </Field>
              </div>
            ) : (
              <Button type="button" variant="link" size="sm" className={cn("justify-self-start px-0")} onClick={() => setMore(true)}>
                Add address, state or a note
              </Button>
            )}
          </fieldset>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={pending}>
              Close
            </Button>
            <Button type="submit" disabled={pending}>
              {pending ? <Loader2 className="animate-spin" aria-hidden /> : <BedDouble aria-hidden />}
              {stay ? "Save" : "Check in"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
