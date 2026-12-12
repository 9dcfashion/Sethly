"use client";

import { useEffect, useRef, useState } from "react";
import { Loader2, MailCheck } from "lucide-react";
import { toast } from "sonner";
import { SubmitButton } from "@/components/shared/submit-button";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAppRouter as useRouter } from "@/lib/use-app-router";
import { cancelSignInAction, pollSignInAction, verifySignInCodeAction } from "./actions";

const POLL_MS = 2500;
const RESEND_COOLDOWN_S = 30;

/**
 * "Check your email" screen. Waits for the link to be confirmed on any device
 * (polling), or for the 6-digit code to be typed here, then signs this browser in.
 */
export function CheckEmail({
  email,
  isNewAccount,
  note,
  onResend,
  onChangeEmail,
}: {
  email: string;
  isNewAccount: boolean;
  note?: string | null;
  /** Sends a fresh email; resolves true when it went out. */
  onResend: () => Promise<boolean>;
  onChangeEmail: () => void;
}) {
  const router = useRouter();
  const [state, setState] = useState<"waiting" | "expired" | "done">("waiting");
  const [code, setCode] = useState("");
  const [codeError, setCodeError] = useState<string | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [resending, setResending] = useState(false);
  const [cooldown, setCooldown] = useState(RESEND_COOLDOWN_S);
  const [round, setRound] = useState(0);
  const finished = useRef(false);

  function finish(redirectTo: string) {
    if (finished.current) return;
    finished.current = true;
    setState("done");
    router.replace(redirectTo);
    router.refresh();
  }

  // Poll while the tab is visible; check again at once when it comes back into view.
  useEffect(() => {
    if (state !== "waiting") return;
    let stopped = false;
    let busy = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const tick = async () => {
      clearTimeout(timer);
      if (stopped) return;
      if (!busy && document.visibilityState === "visible") {
        busy = true;
        try {
          const r = await pollSignInAction();
          if (stopped) return;
          if (r.status === "signed_in") return finish(r.redirectTo);
          if (r.status === "expired" || r.status === "none") return setState("expired");
          if (r.status === "error") toast.error(r.error);
        } catch {
          // Offline for a moment: keep waiting.
        } finally {
          busy = false;
        }
      }
      if (!stopped) timer = setTimeout(tick, POLL_MS);
    };
    const wake = () => {
      if (document.visibilityState === "visible") void tick();
    };

    timer = setTimeout(tick, POLL_MS);
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("focus", wake);
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("focus", wake);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, round]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const t = setTimeout(() => setCooldown((s) => s - 1), 1000);
    return () => clearTimeout(t);
  }, [cooldown]);

  async function submitCode(value: string) {
    if (value.length !== 6 || verifying) return;
    setVerifying(true);
    setCodeError(null);
    try {
      const r = await verifySignInCodeAction({ code: value });
      if (r.ok) return finish(r.data.redirectTo);
      setCodeError(r.error);
      if (r.fieldErrors?._expired) setState("expired");
      setCode("");
    } catch {
      setCodeError("Could not reach the server. Check your connection and try again.");
    } finally {
      setVerifying(false);
    }
  }

  async function resend() {
    setResending(true);
    try {
      if (await onResend()) {
        toast.success("New email sent. Use the newest one.");
        setCode("");
        setCodeError(null);
        setCooldown(RESEND_COOLDOWN_S);
        setState("waiting");
        setRound((n) => n + 1);
      }
    } finally {
      setResending(false);
    }
  }

  async function changeEmail() {
    await cancelSignInAction().catch(() => undefined);
    onChangeEmail();
  }

  if (state === "done") {
    return (
      <div className="mt-8 flex flex-col items-center gap-3 py-6 text-center">
        <Loader2 className="text-primary size-7 animate-spin" aria-hidden />
        <p className="font-medium">Signing you in…</p>
      </div>
    );
  }

  return (
    <div className="mt-6">
      <div className="bg-muted/40 rounded-2xl border p-5 text-center">
        <MailCheck className="text-primary mx-auto size-9" aria-hidden />
        <p className="mt-3 text-lg font-bold">Check your email</p>
        <p className="text-muted-foreground mt-1 text-sm">
          We sent a {isNewAccount ? "confirmation" : "sign-in"} link to{" "}
          <span className="text-foreground font-medium break-all">{email}</span>.
        </p>
        {note ? <p className="text-foreground mt-2 text-sm">{note}</p> : null}

        {state === "waiting" ? (
          <p className="bg-background text-muted-foreground mt-4 inline-flex items-center gap-2 rounded-full px-3 py-1.5 text-xs shadow-xs">
            <span className="relative flex size-2">
              <span className="bg-primary/60 absolute inline-flex size-full animate-ping rounded-full" />
              <span className="bg-primary relative inline-flex size-2 rounded-full" />
            </span>
            Open it on any device (even your phone). This page signs in by itself.
          </p>
        ) : (
          <p className="text-destructive mt-4 text-sm font-medium">
            This link has expired. Send a new email to continue.
          </p>
        )}
      </div>

      {state === "waiting" ? (
        <form
          className="mt-5 grid gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void submitCode(code);
          }}
        >
          <label htmlFor="sign-in-code" className="text-sm font-medium">
            Or type the 6-digit code from the email
          </label>
          <div className="flex gap-2">
            <Input
              id="sign-in-code"
              value={code}
              onChange={(e) => {
                const digits = e.target.value.replace(/\D/g, "").slice(0, 6);
                setCode(digits);
                setCodeError(null);
                if (digits.length === 6) void submitCode(digits);
              }}
              inputMode="numeric"
              autoComplete="one-time-code"
              placeholder="123456"
              aria-invalid={!!codeError}
              className="h-11 text-center font-mono text-lg tracking-[0.4em]"
            />
            <SubmitButton
              pending={verifying}
              pendingText="…"
              className="h-11 px-5"
              disabled={code.length !== 6}
            >
              Verify
            </SubmitButton>
          </div>
          {codeError ? (
            <p className="text-destructive text-xs" role="alert">
              {codeError}
            </p>
          ) : null}
        </form>
      ) : null}

      <div className="mt-5 flex flex-wrap items-center justify-between gap-2 text-sm">
        <Button type="button" variant="ghost" size="sm" onClick={changeEmail}>
          Use a different email
        </Button>
        <Button
          type="button"
          variant={state === "expired" ? "default" : "outline"}
          size="sm"
          disabled={resending || (state === "waiting" && cooldown > 0)}
          onClick={resend}
        >
          {resending
            ? "Sending…"
            : state === "waiting" && cooldown > 0
              ? `Resend in ${cooldown}s`
              : "Send a new email"}
        </Button>
      </div>
      <p className="text-muted-foreground mt-4 text-center text-xs">
        Nothing in your inbox? Check spam or promotions. The email comes from Sethly.
      </p>
    </div>
  );
}
