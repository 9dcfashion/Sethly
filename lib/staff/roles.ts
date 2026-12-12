import "server-only";
import { z } from "zod";
import { ActionError, describeDbError, unwrap } from "@/lib/actions";
import type { AppContext } from "@/lib/auth/context";
import { OTHER_ROLE, PRESET_PREFIX, findAccessLevel, findPreset } from "./role-presets";

export interface RoleChoice {
  role_id: string;
  role_name?: string | null;
  role_access?: string | null;
}

/**
 * The role id for an invite. A ready-made role or a typed-in one is created
 * the first time (with its permissions); after that the same name is reused.
 */
export async function resolveInviteRole(ctx: AppContext, choice: RoleChoice): Promise<string> {
  if (z.uuid().safeParse(choice.role_id).success) return choice.role_id;

  let name: string;
  let permissions: string[];
  let maxDiscount = 0;

  if (choice.role_id.startsWith(PRESET_PREFIX)) {
    const preset = findPreset(choice.role_id.slice(PRESET_PREFIX.length));
    if (!preset) throw new ActionError("Choose a role");
    name = preset.name;
    permissions = preset.permissions;
    maxDiscount = preset.maxDiscountPercent;
  } else if (choice.role_id === OTHER_ROLE) {
    name = (choice.role_name ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
    const level = findAccessLevel(choice.role_access);
    if (name.length < 2 || !level) throw new ActionError("Type the role and choose what it can do");
    if (level.copySystem) {
      const { data: source } = await ctx.supabase
        .from("roles")
        .select("id, max_discount_percent")
        .eq("business_id", ctx.business.id)
        .eq("system_key", level.copySystem)
        .maybeSingle();
      if (!source) throw new ActionError("Could not find the built-in role to copy");
      const { data: perms } = await ctx.supabase
        .from("role_permissions")
        .select("permission")
        .eq("role_id", source.id);
      permissions = ((perms ?? []) as Array<{ permission: string }>).map((p) => p.permission);
      maxDiscount = Number(source.max_discount_percent ?? 0);
    } else {
      permissions = level.permissions ?? [];
    }
  } else {
    throw new ActionError("Choose a role");
  }

  // Reuse a role with the same name (any case), but never hand out Owner by typing its name.
  const { data: existing } = await ctx.supabase
    .from("roles")
    .select("id, name, system_key")
    .eq("business_id", ctx.business.id);
  const same = (
    (existing ?? []) as Array<{ id: string; name: string; system_key: string | null }>
  ).find((r) => r.name.trim().toLowerCase() === name.toLowerCase());
  if (same) {
    if (same.system_key === "owner")
      throw new ActionError("Choose a different role name", {
        role_name: ["Choose a different role name"],
      });
    return same.id;
  }

  const role = unwrap(
    await ctx.supabase
      .from("roles")
      .insert({ business_id: ctx.business.id, name, max_discount_percent: maxDiscount })
      .select("id")
      .single(),
  ) as { id: string };

  if (permissions.length > 0) {
    const { error } = await ctx.supabase
      .from("role_permissions")
      .insert(permissions.map((permission) => ({ role_id: role.id, permission })));
    if (error) {
      await ctx.supabase.from("roles").delete().eq("id", role.id);
      throw new ActionError(`Could not set up the ${name} role: ${describeDbError(error)}`);
    }
  }
  return role.id;
}
