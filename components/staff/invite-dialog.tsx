"use client";

import { useState } from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { UserPlus } from "lucide-react";
import { useForm, useWatch } from "react-hook-form";
import { useShellData } from "@/components/app/topbar";
import { Field } from "@/components/shared/field";
import { RolePicker } from "./role-picker";
import { SubmitButton } from "@/components/shared/submit-button";
import { applyFieldErrors } from "@/components/settings/run-confirm";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useAction } from "@/lib/use-action";
import { staffInviteSchema, type StaffInviteInput } from "@/lib/validation/staff";
import { inviteStaffAction } from "@/app/app/(shell)/staff/actions";
import { InviteLinkPanel, type InviteLinkResult } from "./invite-link";
import { OutletAccessFields, type OutletOption } from "./outlet-access";

export interface RoleOption {
  id: string;
  name: string;
  system_key: string | null;
}

export function InviteDialog({ roles, outlets }: { roles: RoleOption[]; outlets: OutletOption[] }) {
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState<InviteLinkResult | null>(null);
  const { run, pending } = useAction();
  const shell = useShellData();
  // Cafés mostly hire captains (they take orders at the tables); shops mostly hire cashiers.
  const restaurant = shell?.outletKind === "restaurant" || shell?.businessType === "restaurant";
  const defaultRole =
    (restaurant ? roles.find((r) => r.system_key === "captain") : undefined) ??
    roles.find((r) => r.system_key === "cashier") ??
    roles[0];
  const defaults: StaffInviteInput = {
    full_name: "",
    email: "",
    role_id: defaultRole?.id ?? "",
    role_name: "",
    role_access: "",
    all_outlets: true,
    outlet_ids: [],
  };
  const form = useForm<StaffInviteInput>({
    resolver: zodResolver(staffInviteSchema),
    defaultValues: defaults,
  });
  const { errors } = form.formState;
  const allOutlets = useWatch({ control: form.control, name: "all_outlets" });
  const outletIds = useWatch({ control: form.control, name: "outlet_ids" });
  const [roleId, roleName, roleAccess] = useWatch({
    control: form.control,
    name: ["role_id", "role_name", "role_access"],
  });

  function onOpenChange(next: boolean) {
    setOpen(next);
    if (!next) {
      setResult(null);
      form.reset(defaults, { keepFieldsRef: true });
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger asChild>
        <Button>
          <UserPlus aria-hidden /> Invite staff
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[92dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{result ? "Invite created" : "Invite a staff member"}</DialogTitle>
          <DialogDescription>
            {result
              ? "They join from the email in one tap. No password needed."
              : "They get a link to join your business. No password needed."}
          </DialogDescription>
        </DialogHeader>

        {result ? (
          <>
            <InviteLinkPanel result={result} />
            <DialogFooter>
              <Button variant="outline" onClick={() => setResult(null)}>
                Invite another
              </Button>
              <Button onClick={() => onOpenChange(false)}>Done</Button>
            </DialogFooter>
          </>
        ) : (
          <form
            noValidate
            className="grid gap-4"
            onSubmit={form.handleSubmit((values) =>
              run(() => inviteStaffAction(values), {
                onSuccess: (data) => {
                  setResult(data);
                  form.reset(defaults, { keepFieldsRef: true });
                },
                onError: (_e, fieldErrors) => applyFieldErrors(form.setError, fieldErrors),
              }),
            )}
          >
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Name" htmlFor="invite-name" error={errors.full_name?.message}>
                <Input id="invite-name" autoComplete="off" {...form.register("full_name")} />
              </Field>
              <Field label="Email" htmlFor="invite-email" required error={errors.email?.message}>
                <Input id="invite-email" type="email" autoComplete="off" autoCapitalize="none" {...form.register("email")} />
              </Field>
            </div>
            <RolePicker
              idPrefix="invite-role"
              roles={roles}
              food={restaurant || shell?.businessType === "both"}
              shop={shell?.businessType !== "restaurant"}
              value={{ role_id: roleId, role_name: roleName, role_access: roleAccess }}
              onChange={(next) => {
                form.setValue("role_id", next.role_id, { shouldDirty: true });
                form.setValue("role_name", next.role_name ?? "", { shouldDirty: true });
                form.setValue("role_access", next.role_access ?? "", { shouldDirty: true });
                form.clearErrors(["role_id", "role_name", "role_access"]);
              }}
              errors={{
                role_id: errors.role_id?.message,
                role_name: errors.role_name?.message,
                role_access: errors.role_access?.message,
              }}
            />
            <OutletAccessFields
              idPrefix="invite"
              outlets={outlets}
              allOutlets={allOutlets}
              outletIds={outletIds}
              onChange={(next) => {
                form.setValue("all_outlets", next.allOutlets, { shouldDirty: true });
                form.setValue("outlet_ids", next.outletIds, { shouldDirty: true });
                form.clearErrors("outlet_ids");
              }}
              error={errors.outlet_ids?.message}
            />
            <DialogFooter>
              <SubmitButton pending={pending} size="lg">
                Send invite
              </SubmitButton>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
