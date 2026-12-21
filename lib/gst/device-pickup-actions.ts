"use server";

import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { runAction, type ActionResult } from "@/lib/actions";
import { rolledDeviceKey, type DeviceRoll } from "@/lib/offline/device-roll";
import { createAdminClient } from "@/lib/supabase/admin";
import { uuid } from "@/lib/validation/common";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function sameHex(a: string, b: string): boolean {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

const schema = z.object({
  outlet_id: uuid,
  device: z.object({ id: uuid, key: z.string().min(32).max(200) }).nullable(),
});

/**
 * D28: what the till checks on every online refresh. `scheme` is the business's GST scheme now
 * (the till reloads its tax context when it changed). For a billing tablet whose composition
 * series was rolled at the switch to regular GST, `roll` is its successor registration and new
 * series, taken over here (the tablet proves it holds its key; the successor's key is derived
 * from it). Idempotent: asking again returns the same.
 */
export async function posSchemePickupAction(input: unknown): Promise<ActionResult<{ scheme: string; roll: DeviceRoll | null }>> {
  return runAction(schema, input, { perm: "sales.create" }, async (data, ctx) => {
    let roll: DeviceRoll | null = null;
    if (data.device && ctx.business.gst_scheme === "regular" && ctx.outlets.some((o) => o.id === data.outlet_id)) {
      const admin = createAdminClient();
      const { data: device } = await admin
        .from("pos_devices")
        .select("id, business_id, outlet_id, device_key_hash, is_active")
        .eq("id", data.device.id)
        .maybeSingle<{ id: string; business_id: string; outlet_id: string; device_key_hash: string; is_active: boolean }>();
      if (
        device &&
        device.is_active &&
        device.business_id === ctx.business.id &&
        device.outlet_id === data.outlet_id &&
        sameHex(sha256(data.device.key), device.device_key_hash)
      ) {
        const { data: r, error } = await admin.rpc("pickup_device_roll", { p_old_device_id: device.id, p_key_hash: sha256(rolledDeviceKey(data.device.key)) });
        if (!error && r) {
          const x = r as { device_id: string; prefix: string; fy: string; next: number };
          roll = { device_id: x.device_id, prefix: x.prefix, fy: x.fy, next: Number(x.next) };
        }
      }
    }
    return { scheme: ctx.business.gst_scheme, roll };
  });
}
