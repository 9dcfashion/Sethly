import { OTHER_ROLE, PRESET_PREFIX, findAccessLevel, findPreset } from "@/lib/staff/role-presets";
import { z } from "zod";
import { emailRequired, optionalText, percentRequired, requiredText, uuid, uuidOptional } from "./common";

const outletIds = z.array(uuid).max(500);

const needsAnOutlet = <T extends { all_outlets: boolean; outlet_ids: string[] }>(v: T) =>
  v.all_outlets || v.outlet_ids.length > 0;
const NEEDS_AN_OUTLET = { path: ["outlet_ids"], message: "Choose at least one outlet, or give access to all outlets" };

/**
 * The role picked when inviting: a role id, a ready-made role ("preset:accountant")
 * or "other" with a typed title and an access level. See lib/staff/role-presets.ts.
 */
export const roleChoiceFields = {
  role_id: z
    .string()
    .trim()
    .min(1, "Choose a role")
    .refine(
      (v) =>
        z.uuid().safeParse(v).success ||
        v === OTHER_ROLE ||
        (v.startsWith(PRESET_PREFIX) && !!findPreset(v.slice(PRESET_PREFIX.length))),
      "Choose a role",
    ),
  role_name: z.string().trim().max(60, "Use at most 60 characters").nullish(),
  role_access: z.string().trim().max(20).nullish(),
};

export function checkRoleChoice(
  v: { role_id: string; role_name?: string | null; role_access?: string | null },
  ctx: z.RefinementCtx,
) {
  if (v.role_id !== OTHER_ROLE) return;
  if (!v.role_name || v.role_name.replace(/\s+/g, " ").trim().length < 2) {
    ctx.addIssue({
      code: "custom",
      path: ["role_name"],
      message: "Type the role, e.g. Tailor or Supervisor",
    });
  }
  if (!findAccessLevel(v.role_access)) {
    ctx.addIssue({
      code: "custom",
      path: ["role_access"],
      message: "Choose what this role can do",
    });
  }
}

export const staffInviteSchema = z
  .object({
    full_name: optionalText(100),
    email: emailRequired,
    ...roleChoiceFields,
    all_outlets: z.boolean(),
    outlet_ids: outletIds,
  })
  .refine(needsAnOutlet, NEEDS_AN_OUTLET)
  .superRefine(checkRoleChoice);

export const memberRoleSchema = z.object({ member_id: uuid, role_id: uuid });

export const memberOutletsSchema = z
  .object({ member_id: uuid, all_outlets: z.boolean(), outlet_ids: outletIds })
  .refine(needsAnOutlet, NEEDS_AN_OUTLET);

export const memberActiveSchema = z.object({ member_id: uuid, is_active: z.boolean() });

export const invitationIdSchema = z.object({ invitation_id: uuid });

export const roleCreateSchema = z.object({
  name: requiredText("Role name", 60),
  copy_from: uuidOptional,
});

export const roleSaveSchema = z.object({
  role_id: uuid,
  /** Ignored for system roles (they cannot be renamed). */
  name: requiredText("Role name", 60),
  max_discount_percent: percentRequired,
  /** Ignored for system roles (their permissions are fixed). */
  permissions: z.array(z.string().trim().min(1).max(60)).max(200),
});

export const roleIdSchema = z.object({ role_id: uuid });

export type StaffInviteInput = z.input<typeof staffInviteSchema>;
export type RoleCreateInput = z.input<typeof roleCreateSchema>;

/** Permissions that let someone change who can do what. Granting them deserves a warning. */
export const ADMIN_PERMISSIONS: readonly string[] = ["staff.manage", "settings.manage"];
