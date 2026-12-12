"use client";

import { useState, useSyncExternalStore } from "react";
import { CheckCircle2, MonitorSmartphone, ShieldCheck } from "lucide-react";
import { SubmitButton } from "@/components/shared/submit-button";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";
import { confirmLinkAction, continueOnThisDeviceAction } from "../../actions";

const noSubscribe = () => () => {};

/** The request time in the viewer's own time zone (rendered after hydration, so server and browser agree). */
function LocalTime({ iso }: { iso: string }) {
  const text = useSyncExternalStore(
    noSubscribe,
    () =>
      new Intl.DateTimeFormat(undefined, {
        hour: "numeric",
        minute: "2-digit",
        day: "numeric",
        month: "short",
      }).format(new Date(iso)),
    () => "",
  );
  return <time dateTime={iso}>{text}</time>;
}

export function LinkConfirm({
  token,
  email,
  isNewAccount,
  device,
  requestedAt,
  sameBrowser,
  alreadyApproved,
}: {
  token: string;
  email: string;
  isNewAccount: boolean;
  device: string | null;
  requestedAt: string;
  sameBrowser: boolean;
  alreadyApproved: boolean;
}) {
  const router = useRouter();
  const confirm = useAction();
  const here = useAction();
  const [approved, setApproved] = useState(alreadyApproved);

  function go(redirectTo: string) {
    router.replace(redirectTo);
    router.refresh();
  }

  if (approved) {
    return (
      <div className="text-center">
        <CheckCircle2 className="text-success mx-auto size-10" aria-hidden />
        <h1 className="mt-3 text-2xl font-extrabold tracking-tight">
          {isNewAccount ? "Email confirmed" : "Sign-in approved"}
        </h1>
        <p className="text-muted-foreground mt-2 text-sm">
          Go back to the screen where you entered{" "}
          <span className="text-foreground font-medium">{email}</span>
          {device ? <> ({device})</> : null}. It signs in by itself in a few seconds. You can close
          this tab.
        </p>
        <div className="bg-muted/40 mt-6 rounded-xl border p-4 text-left">
          <p className="flex items-center gap-2 text-sm font-medium">
            <MonitorSmartphone className="text-primary size-4" aria-hidden /> Want to use Sethly on
            this device too?
          </p>
          <SubmitButton
            type="button"
            variant="outline"
            className="mt-3 w-full"
            pending={here.pending}
            pendingText="Signing in…"
            onClick={() =>
              here.run(() => continueOnThisDeviceAction(token), {
                onSuccess: ({ redirectTo }) => go(redirectTo),
              })
            }
          >
            Continue on this device
          </SubmitButton>
        </div>
      </div>
    );
  }

  return (
    <div className="text-center">
      <ShieldCheck className="text-primary mx-auto size-10" aria-hidden />
      <h1 className="mt-3 text-2xl font-extrabold tracking-tight">
        {isNewAccount ? "Confirm your email" : "Confirm sign-in"}
      </h1>
      <p className="text-muted-foreground mt-2 text-sm">
        {isNewAccount ? "Finish creating the Sethly account for" : "Sign in to Sethly as"}{" "}
        <span className="text-foreground font-medium break-all">{email}</span>
      </p>
      <dl className="bg-muted/40 mx-auto mt-5 grid max-w-xs grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-xl border px-4 py-3 text-left text-sm">
        <dt className="text-muted-foreground">Asked from</dt>
        <dd className="font-medium">
          {sameBrowser ? "This browser" : (device ?? "Another device")}
        </dd>
        <dt className="text-muted-foreground">At</dt>
        <dd className="font-medium">
          <LocalTime iso={requestedAt} />
        </dd>
      </dl>
      <SubmitButton
        type="button"
        size="lg"
        className="mt-6 w-full"
        pending={confirm.pending}
        pendingText="Confirming…"
        onClick={() =>
          confirm.run(() => confirmLinkAction(token), {
            onSuccess: (r) => {
              if (r.signedIn && r.redirectTo) go(r.redirectTo);
              else setApproved(true);
            },
          })
        }
      >
        {isNewAccount ? "Confirm email" : "Confirm and sign in"}
      </SubmitButton>
      <p className="text-muted-foreground mt-4 text-xs">
        Did not ask for this? Close this page. Nothing happens unless you confirm.
      </p>
    </div>
  );
}
