"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Switch } from "@/components/ui/switch";
import { setCouponActiveAction } from "@/lib/coupons/actions";
import { useAppRouter as useRouter } from "@/lib/use-app-router";

/** The on/off switch on a coupon row: one tap, no confirmation (nothing is lost). */
export function CouponActiveSwitch({ id, code, isActive }: { id: string; code: string; isActive: boolean }) {
  const router = useRouter();
  const [on, setOn] = useState(isActive);
  const [busy, setBusy] = useState(false);

  async function change(next: boolean) {
    setOn(next);
    setBusy(true);
    try {
      const result = await setCouponActiveAction({ id, is_active: next });
      if (!result.ok) {
        setOn(!next);
        toast.error(result.error);
        return;
      }
      toast.success(next ? `${code} is on` : `${code} is off`);
      router.refresh();
    } catch {
      setOn(!next);
      toast.error("Could not reach the server. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  return <Switch checked={on} disabled={busy} onCheckedChange={(v) => void change(v)} aria-label={on ? `Switch off ${code}` : `Switch on ${code}`} />;
}
