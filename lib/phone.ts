import {
  AsYouType,
  getCountries,
  getCountryCallingCode,
  getExampleNumber,
  parsePhoneNumberFromString,
  type CountryCode,
} from "libphonenumber-js/min";
import metadata from "libphonenumber-js/min/metadata";
import examples from "libphonenumber-js/mobile/examples";

/**
 * Phone numbers from any country. Shared by the browser (the phone field) and
 * the server (validation). Uses libphonenumber's "min" metadata: every
 * country's calling code, trunk prefix and valid number lengths.
 */

export type { CountryCode };

export const DEFAULT_COUNTRY: CountryCode = "IN";

export interface Country {
  code: CountryCode;
  /** Calling code without the "+", e.g. "91". */
  dial: string;
}

/** Every country libphonenumber knows (about 245), with its calling code. */
export const COUNTRIES: Country[] = getCountries().map((code) => ({
  code,
  dial: getCountryCallingCode(code),
}));

const KNOWN = new Set<string>(getCountries());

export function isCountryCode(value: unknown): value is CountryCode {
  return typeof value === "string" && KNOWN.has(value);
}

/** "44" → "GB": the main country for a calling code. */
function countryForCallingCode(code: string): CountryCode | undefined {
  const main = (metadata as { country_calling_codes: Record<string, string[]> })
    .country_calling_codes[code]?.[0];
  return isCountryCode(main) ? main : undefined;
}

export function dialCode(country: CountryCode): string {
  return getCountryCallingCode(country);
}

/** "IN" → 🇮🇳 (two regional-indicator letters; the flag font draws them on Windows too). */
export function flagEmoji(code: string): string {
  return String.fromCodePoint(
    ...[...code.toUpperCase()].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65),
  );
}

// Zero code points of the digit sets people paste from (Hindi and other Indian scripts,
// Arabic, full-width). Each block holds 0–9 in order.
const DIGIT_ZEROS = [
  0x0660, 0x06f0, 0x0966, 0x09e6, 0x0a66, 0x0ae6, 0x0b66, 0x0be6, 0x0c66, 0x0ce6, 0x0d66, 0xff10,
];

/**
 * Whatever was typed or pasted → plain text with ASCII digits: "tel:" links,
 * Hindi/Arabic/full-width digits, non-breaking and zero-width spaces, the
 * full-width plus sign, and "ext." tails are all handled.
 */
export function cleanPhoneText(raw: string): string {
  let text = raw.normalize("NFKC").replace(/^\s*tel:/i, "");
  text = text.replace(/\p{Nd}/gu, (ch) => {
    const cp = ch.codePointAt(0)!;
    for (const zero of DIGIT_ZEROS) if (cp >= zero && cp <= zero + 9) return String(cp - zero);
    return ch;
  });
  // Drop "ext. 12" / "x12" tails, and a second number after ",", ";", " / " or " or ".
  text = text
    .replace(/\s*(?:ext\.?|extension|x|#)\s*\d+\s*$/i, "")
    .split(/[,;]|\s\/\s|\s+or\s+/i)[0];
  return text.replace(/[​-‍⁠﻿]/g, "").trim();
}

export interface PhoneParts {
  country: CountryCode;
  /** National significant digits, without the trunk "0" (e.g. "9876543210"). */
  national: string;
}

/**
 * Split typed or pasted text into country + national digits. Understands
 * "98765 43210", "9876543210", "09876543210", "+91 98765-43210", "0091 98765 43210",
 * "91 9876543210", "(+91) 98765 43210", "+44 7911 123456", "00 1 415 555 2671".
 * `country` is the one currently picked; a "+"/"00" number can switch it.
 */
export function parsePhoneInput(raw: string, country: CountryCode): PhoneParts {
  const text = cleanPhoneText(raw);
  const digits = text.replace(/\D/g, "");
  if (!digits) return { country, national: "" };

  const international = /^\(?\s*\+/.test(text)
    ? `+${digits}`
    : digits.startsWith("00")
      ? `+${digits.slice(2)}`
      : null;
  if (international) {
    const parsed = parsePhoneNumberFromString(international);
    if (parsed) {
      // Countries that share a code (+1, +44, +7 …): keep the one picked while the number is valid there.
      // Otherwise prefer the code's main country (GB over Guernsey, US over Antigua) when the number fits it.
      const validIn = (c: CountryCode | undefined) =>
        !!c && !!parsePhoneNumberFromString(parsed.nationalNumber, c)?.isValid();
      const main = countryForCallingCode(parsed.countryCallingCode);
      const next =
        parsed.countryCallingCode === getCountryCallingCode(country) &&
        (validIn(country) || !parsed.country)
          ? country
          : validIn(main)
            ? main!
            : (parsed.country ?? main ?? country);
      return { country: next, national: parsed.nationalNumber };
    }
    return { country, national: digits };
  }

  // No "+": national number, maybe with the trunk "0", maybe with the country code in front ("91…", "091…").
  const stripped = digits.replace(/^0+/, "");
  for (const candidate of [digits, stripped]) {
    const parsed = candidate ? parsePhoneNumberFromString(candidate, country) : undefined;
    if (parsed?.isValid() && parsed.countryCallingCode === getCountryCallingCode(country)) {
      return { country, national: parsed.nationalNumber };
    }
  }
  return { country, national: stripped || digits };
}

/** Country + national digits → E.164 "+<code><number>" (trunk prefix handled), or "" when empty. */
export function toE164(country: CountryCode, national: string): string {
  const digits = national.replace(/\D/g, "");
  if (!digits) return "";
  const parsed = parsePhoneNumberFromString(digits, country);
  return parsed?.number ?? `+${getCountryCallingCode(country)}${digits.replace(/^0+/, "")}`;
}

/** Any stored value (E.164, "+91 98765 43210", legacy "9876543210", "022-2345 6789") → parts for the field. */
export function partsFromValue(
  value: string | null | undefined,
  fallback: CountryCode = DEFAULT_COUNTRY,
): PhoneParts {
  if (!value) return { country: fallback, national: "" };
  return parsePhoneInput(value, fallback);
}

/** A sample number for the placeholder, written the local way ("81234 56789"). */
export function examplePhone(country: CountryCode): string {
  const example = getExampleNumber(country, examples);
  return example ? new AsYouType(country).input(example.nationalNumber) : "";
}

/** Local formatting as the number grows: "9876543210" → "98765 43210". */
export function formatNational(country: CountryCode, national: string): string {
  return national ? new AsYouType(country).input(national) : "";
}

export type PhoneKind = "mobile" | "any";

/**
 * Validate and normalise. Returns E.164 ("+919876543210") or null when invalid.
 * `mobile` also rejects Indian numbers that are not mobiles (must start 6–9).
 * Bare digits with no "+" are read as Indian, as numbers were always typed here.
 */
export function normalisePhone(value: string, kind: PhoneKind = "any"): string | null {
  const text = cleanPhoneText(value);
  if (!text.replace(/\D/g, "")) return null;
  const { country, national } = parsePhoneInput(text, DEFAULT_COUNTRY);
  const parsed = parsePhoneNumberFromString(national, country);
  if (!parsed || !parsed.isValid()) return null;
  if (kind === "mobile" && parsed.country === "IN" && !/^[6-9]\d{9}$/.test(parsed.nationalNumber))
    return null;
  return parsed.number;
}

/** E.164 → "+91 98765 43210" for bills, lists and messages. Anything else is returned as it is. */
export function formatPhoneForDisplay(value: string | null | undefined): string {
  if (!value) return "";
  const parsed = parsePhoneNumberFromString(
    value.startsWith("+") ? value : cleanPhoneText(value),
    DEFAULT_COUNTRY,
  );
  return parsed?.isValid() ? parsed.formatInternational() : value;
}
