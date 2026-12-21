"use client";

import { useRouter } from "next/navigation";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { setBillKotAction } from "@/lib/cafe/actions";
import { useAction } from "@/lib/use-action";

export interface BillKotOutlet {
  id: string;
  name: string;
  on: boolean;
}

/**
 * Settings → Restaurant and café: "Send dishes on bills to the kitchen screen", per
 * café outlet (wave 3, D20). On: a bill made on the billing screen sends its dishes
 * to the kitchen screen as a KOT (also when the tablet was offline), and the till
 * offers "Pay later" for a guest who pays at pickup. Off: bills never reach the kitchen.
 */
export function BillKotSettings({ outlets }: { outlets: BillKotOutlet[] }) {
  const router = useRouter();
  const { run, pending } = useAction();
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Billing screen and the kitchen</CardTitle>
        <p className="text-sm text-muted-foreground">
          For a counter café that bills first: the dishes on the bill go to the kitchen screen by themselves, with the bill number, and the cashier can
          print the KOT. Turn it off if this outlet only bills on the billing screen and does not use the kitchen screen.
        </p>
      </CardHeader>
      <CardContent>
        <ul className="divide-y rounded-xl border bg-background">
          {outlets.map((o) => (
            <li key={o.id} className="flex items-center gap-3 px-3 py-3">
              <div className="min-w-0 flex-1">
                <p className="font-medium">
                  Send dishes on bills to the kitchen screen{outlets.length > 1 ? <span className="text-muted-foreground"> · {o.name}</span> : null}
                </p>
                <p className="text-sm text-muted-foreground">
                  {o.on
                    ? "On: every bill with dishes reaches the kitchen screen once. The till also has \u201cPay later\u201d for a guest who pays at pickup."
                    : "Off: bills made on the billing screen do not reach the kitchen screen."}
                </p>
              </div>
              <Switch
                checked={o.on}
                disabled={pending}
                aria-label={`Send dishes on bills to the kitchen screen at ${o.name}`}
                onCheckedChange={(on) =>
                  run(() => setBillKotAction({ outlet_id: o.id, on }), {
                    success: on ? "Dishes on bills now go to the kitchen screen" : "Bills no longer go to the kitchen screen",
                    onSuccess: () => router.refresh(),
                  })
                }
              />
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}
