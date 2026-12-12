import { Button, Link, Section, Text } from "@react-email/components";
import { EmailLayout, buttonStyle, textStyle } from "./layout";

export interface SignInEmailProps {
  /** True for a new account (sign-up), false for signing in. */
  isNewAccount: boolean;
  name?: string | null;
  confirmUrl: string;
  code: string;
  expiresInMinutes: number;
  /** "Chrome on Windows", when known. */
  device?: string | null;
}

const muted = { ...textStyle, color: "#71717a", fontSize: 12 } as const;

function spacedCode(code: string) {
  return `${code.slice(0, 3)} ${code.slice(3)}`;
}

export function signInEmailSubject(p: Pick<SignInEmailProps, "isNewAccount" | "code">): string {
  return p.isNewAccount
    ? `Confirm your email for Sethly (code ${p.code})`
    : `Your Sethly sign-in link (code ${p.code})`;
}

export function SignInEmail({
  isNewAccount,
  name,
  confirmUrl,
  code,
  expiresInMinutes,
  device,
}: SignInEmailProps) {
  return (
    <EmailLayout
      preview={
        isNewAccount
          ? "Confirm your email to finish creating your Sethly account"
          : "Tap to sign in to Sethly"
      }
      heading="Sethly"
    >
      <Text style={textStyle}>Hi{name ? ` ${name}` : ""},</Text>
      <Text style={textStyle}>
        {isNewAccount
          ? "Tap the button to confirm your email and finish creating your Sethly account."
          : "Tap the button to sign in to Sethly. No password needed."}
      </Text>
      <Button
        href={confirmUrl}
        style={{ ...buttonStyle("#191D3D"), fontSize: 15, padding: "12px 22px" }}
      >
        {isNewAccount ? "Confirm email" : "Confirm and sign in"}
      </Button>
      <Text style={{ ...muted, marginTop: 14 }}>
        You can open this on any device. If you started on a computer, it signs in by itself once
        you confirm here.
      </Text>

      <Section
        style={{
          backgroundColor: "#f4f4f5",
          borderRadius: 10,
          margin: "8px 0 14px",
          padding: "12px 16px",
        }}
      >
        <Text style={{ ...muted, margin: 0 }}>Or type this code on the sign-in screen:</Text>
        <Text
          style={{
            color: "#191D3D",
            fontSize: 28,
            fontWeight: 700,
            letterSpacing: 6,
            margin: "4px 0 0",
          }}
        >
          {spacedCode(code)}
        </Text>
      </Section>

      <Text style={muted}>
        The link and code work once, for {expiresInMinutes} minutes
        {device ? <>. Requested from {device}</> : null}. If the button does not work, copy this
        link into your browser: <Link href={confirmUrl}>{confirmUrl}</Link>
      </Text>
      <Text style={muted}>
        If you did not try to {isNewAccount ? "create an account" : "sign in"}, ignore this email.
        Nobody can get in without it.
      </Text>
    </EmailLayout>
  );
}

export function signInEmailText(p: SignInEmailProps): string {
  return [
    `Hi${p.name ? ` ${p.name}` : ""},`,
    "",
    p.isNewAccount
      ? "Confirm your email to finish creating your Sethly account:"
      : "Sign in to Sethly (no password needed):",
    p.confirmUrl,
    "",
    `Or type this code on the sign-in screen: ${spacedCode(p.code)}`,
    "",
    `The link and code work once, for ${p.expiresInMinutes} minutes${p.device ? `. Requested from ${p.device}` : ""}.`,
    `If you did not try to ${p.isNewAccount ? "create an account" : "sign in"}, ignore this email.`,
  ].join("\n");
}
