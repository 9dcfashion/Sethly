"use client";

import { useState } from "react";
import { BedDouble, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { setOutletRoomsAction } from "@/lib/folio/actions";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";

/** One tap on the Rooms page when the outlet has no rooms yet (owner only). */
export function TurnOnRoomsButton({ outletId, outletName }: { outletId: string; outletName: string }) {
  const router = useRouter();
  const { run, pending } = useAction();
  return (
    <Button
      disabled={pending}
      onClick={() =>
        run(() => setOutletRoomsAction({ outlet_id: outletId, on: true }), {
          success: `Rooms are on for ${outletName}`,
          onSuccess: () => router.refresh(),
        })
      }
    >
      {pending ? <Loader2 className="animate-spin" aria-hidden /> : <BedDouble aria-hidden />}
      Turn on rooms for {outletName}
    </Button>
  );
}

export interface OutletRoomsRow {
  id: string;
  name: string;
  hasRooms: boolean;
}

/** Settings → Restaurant: which outlets have rooms (a hotel or homestay of your own). */
export function OutletRoomsSettings({ outlets }: { outlets: OutletRoomsRow[] }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Rooms (your own hotel or homestay)</CardTitle>
        <p className="text-sm text-muted-foreground">
          Turn on to check guests in, put room service on the room bill and take one payment at check-out. Rooms then show in the menu.
        </p>
      </CardHeader>
      <CardContent className="grid gap-3">
        {outlets.map((o) => (
          <RoomsSwitch key={o.id} outlet={o} />
        ))}
      </CardContent>
    </Card>
  );
}

function RoomsSwitch({ outlet }: { outlet: OutletRoomsRow }) {
  const router = useRouter();
  const [on, setOn] = useState(outlet.hasRooms);
  const { run, pending } = useAction();
  const id = `rooms-${outlet.id}`;
  return (
    <div className="flex min-h-11 items-center justify-between gap-3">
      <label htmlFor={id} className="text-sm font-medium">
        Rooms at {outlet.name}
      </label>
      <Switch
        id={id}
        checked={on}
        disabled={pending}
        onCheckedChange={(next) => {
          setOn(next);
          run(() => setOutletRoomsAction({ outlet_id: outlet.id, on: next }), {
            success: next ? `Rooms are on for ${outlet.name}` : `Rooms are off for ${outlet.name}`,
            onSuccess: () => router.refresh(),
            onError: () => setOn(!next),
          });
        }}
      />
    </div>
  );
}
