import { z } from "zod";
import { formatPhoneForDisplay, normalisePhone, type PhoneKind } from "@/lib/phone";

/**
 * Phone fields with a country picker. Kept out of ./common so the phone
 * metadata only loads on the pages that ask for a number.
 */
function phoneOptional(kind: PhoneKind, message: string, output: "e164" | "display") {
  return z
    .string()
    .nullish()
    .transform((v, ctx) => {
      if (!v || !v.replace(/\D/g, "")) return null;
      const n = normalisePhone(v, kind);
      if (!n) {
        ctx.addIssue({ code: "custom", message });
        return z.NEVER;
      }
      return output === "e164" ? n : formatPhoneForDisplay(n);
    });
}

/** A person's mobile, any country → E.164 ("+447911123456"). */
export const mobileIntlOptional = phoneOptional(
  "mobile",
  "Enter a valid mobile number for the selected country",
  "e164",
);

/**
 * A business or outlet number (mobile or landline), any country → "+91 22 2345 6789".
 * Stored formatted because it is printed as it is on bills.
 */
export const businessPhoneOptional = phoneOptional(
  "any",
  "Enter a valid phone number for the selected country",
  "display",
);
