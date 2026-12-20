"use client";

import { useState } from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { Copy, MailCheck } from "lucide-react";
import { useForm, useWatch } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";
import { Field } from "@/components/shared/field";
import { RolePicker } from "@/components/staff/role-picker";
import { SubmitButton } from "@/components/shared/submit-button";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAction } from "@/lib/use-action";
import { emailRequired } from "@/lib/validation/common";
import { checkRoleChoice, roleChoiceFields } from "@/lib/validation/staff";
import { inviteStaffDuringOnboardingAction, skipStepAction } from "../actions";
import type { WizardData } from "../wizard";
import { StepFooter, servesFood, useGoToStep } from "./shared";

const schema = z
  .object({ email: emailRequired, full_name: z.string().trim().max(100), ...roleChoiceFields })
  .superRefine(checkRoleChoice);
type Values = z.input<typeof schema>;

export function InviteStep({ data }: { data: WizardData }) {
  const goTo = useGoToStep();
  const invite = useAction();
  const next = useAction();
  const [sent, setSent] = useState<Array<{ email: string; acceptUrl: string; emailed: boolean }>>(
    [],
  );
  const food = servesFood(data);
  const shop = (data.business?.business_type ?? "retail") !== "restaurant";
  // A café's first hire is usually a captain; a shop's a cashier.
  const defaultRole =
    (food ? data.roles.find((r) => r.system_key === "captain") : undefined) ??
    data.roles.find((r) => r.system_key === "cashier") ??
    data.roles[0];
  const form = useForm<Values>({
    resolver: zodResolver(schema),
    defaultValues: {
      email: "",
      full_name: "",
      role_id: defaultRole?.id ?? "",
      role_name: "",
      role_access: "",
    },
  });
  const { errors } = form.formState;
  const [roleId, roleName, roleAccess] = useWatch({
    control: form.control,
    name: ["role_id", "role_name", "role_access"],
  });

  const pendingEmails = [
    ...new Set([...data.invites.map((i) => i.email), ...sent.map((s) => s.email)]),
  ];

  return (
    <div>
      <form
        noValidate
        className="grid items-start gap-4 sm:grid-cols-2"
        onSubmit={form.handleSubmit((values) =>
          invite.run(() => inviteStaffDuringOnboardingAction(values), {
            success: (r) =>
              r.emailed ? `Invite sent to ${r.email}` : `Invite created for ${r.email}`,
            onSuccess: (r) => {
              setSent((s) => [...s, r]);
              form.reset({
                email: "",
                full_name: "",
                role_id: r.roleId,
                role_name: "",
                role_access: "",
              }, { keepFieldsRef: true });
            },
          }),
        )}
      >
        <Field label="Name" htmlFor="full_name" error={errors.full_name?.message}>
          <Input id="full_name" {...form.register("full_name")} />
        </Field>
        <Field label="Email" htmlFor="email" required error={errors.email?.message}>
          <Input id="email" type="email" {...form.register("email")} />
        </Field>
        <div className="sm:col-span-2">
          <RolePicker
            roles={data.roles}
            food={food}
            shop={shop}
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
        </div>
        <div className="sm:col-span-2">
          <SubmitButton pending={invite.pending} variant="outline">
            Send invite
          </SubmitButton>
        </div>
      </form>

      <p className="text-muted-foreground mt-3 text-xs">
        Everyone signs in with their own email, no password. You can fine-tune roles and outlet
        access later under Staff.
      </p>

      {pendingEmails.length > 0 ? (
        <ul className="mt-5 grid gap-2">
          {pendingEmails.map((email) => {
            const fresh = sent.find((s) => s.email === email);
            return (
              <li
                key={email}
                className="bg-card flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-sm"
              >
                <span className="inline-flex items-center gap-2">
                  <MailCheck className="size-4 text-emerald-600" aria-hidden /> {email}
                  <span className="text-muted-foreground text-xs">Invite pending</span>
                </span>
                {fresh ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() =>
                      navigator.clipboard.writeText(fresh.acceptUrl).then(
                        () => toast.success("Invite link copied. You can share it on WhatsApp."),
                        () => toast.error("Could not copy the link"),
                      )
                    }
                  >
                    <Copy aria-hidden /> Copy invite link
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          next.run(() => skipStepAction(6), { onSuccess: () => goTo(7) });
        }}
      >
        <StepFooter
          step={6}
          pending={next.pending}
          submitLabel={pendingEmails.length ? "Continue" : "Skip for now"}
        />
      </form>
    </div>
  );
}
