"use client";

import * as React from "react";
import { ChevronDown } from "lucide-react";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  COUNTRIES,
  DEFAULT_COUNTRY,
  cleanPhoneText,
  dialCode,
  examplePhone,
  flagEmoji,
  formatNational,
  isCountryCode,
  parsePhoneInput,
  partsFromValue,
  toE164,
  type CountryCode,
} from "@/lib/phone";
import { cn } from "@/lib/utils";

/**
 * Phone number with a country picker (India by default). The value is E.164
 * ("+919876543210") or "" when empty; validate it with the zod phone schemas.
 *
 * Typing or pasting any common form works: "98765 43210", "09876543210",
 * "+91 98765-43210", "0091…", "91…", Hindi digits, "tel:" links. A pasted
 * "+44 …" or "001 …" number switches the country by itself.
 */
export function PhoneInput({
  id,
  name,
  value,
  onChange,
  onBlur,
  defaultCountry = DEFAULT_COUNTRY,
  invalid,
  disabled,
  autoComplete = "tel",
  placeholder,
  className,
}: {
  id?: string;
  name?: string;
  value: string | null | undefined;
  onChange: (value: string) => void;
  onBlur?: () => void;
  defaultCountry?: CountryCode;
  invalid?: boolean;
  disabled?: boolean;
  autoComplete?: string;
  placeholder?: string;
  className?: string;
}) {
  const initial = React.useMemo(() => partsFromValue(value, defaultCountry), []); // eslint-disable-line react-hooks/exhaustive-deps
  const [country, setCountry] = React.useState<CountryCode>(initial.country);
  const [text, setText] = React.useState(() => formatNational(initial.country, initial.national));
  const [open, setOpen] = React.useState(false);
  const inputRef = React.useRef<HTMLInputElement>(null);
  const emitted = React.useRef<string>(toE164(initial.country, initial.national));

  // A value set from outside (form reset, saved data loading) replaces what is shown.
  React.useEffect(() => {
    const incoming = value ?? "";
    if (incoming === emitted.current) return;
    const parts = partsFromValue(incoming, country);
    emitted.current = toE164(parts.country, parts.national);
    setCountry(parts.country);
    setText(formatNational(parts.country, parts.national));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  function emit(nextCountry: CountryCode, national: string) {
    const e164 = toE164(nextCountry, national);
    emitted.current = e164;
    onChange(e164);
  }

  function handleText(raw: string) {
    const cleaned = cleanPhoneText(raw);
    const digits = cleaned.replace(/\D/g, "");
    const looksInternational =
      /^\(?\s*\+/.test(cleaned) || (digits.startsWith("00") && digits.length > 8);
    const parts = parsePhoneInput(raw, country);
    if (looksInternational) {
      // "+44 7911 123456" → pick GB, show "7911 123456".
      setCountry(parts.country);
      setText(formatNational(parts.country, parts.national));
    } else {
      // Keep what they typed (only digits and the usual separators) so the caret does not jump.
      setText(cleaned.replace(/[^\d\s\-().]/g, ""));
    }
    emit(parts.country, parts.national);
  }

  function pickCountry(code: CountryCode) {
    setCountry(code);
    setOpen(false);
    const parts = parsePhoneInput(text, code);
    emit(code, parts.national);
    requestAnimationFrame(() => inputRef.current?.focus());
  }

  return (
    <div
      className={cn(
        "border-input bg-background focus-within:border-ring focus-within:ring-ring/50 dark:bg-input/30 flex h-10 w-full min-w-0 items-stretch rounded-lg border shadow-xs transition-colors focus-within:ring-3",
        invalid && "border-destructive ring-destructive/20 ring-3",
        disabled && "pointer-events-none opacity-50",
        className,
      )}
    >
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            disabled={disabled}
            aria-label={`Country code +${dialCode(country)}. Change country`}
            className="border-input hover:bg-muted/60 focus-visible:bg-muted flex shrink-0 items-center gap-1.5 rounded-l-lg border-r pr-2 pl-3 text-sm outline-none"
          >
            <Flag code={country} />
            <span className="tabular font-medium">+{dialCode(country)}</span>
            <ChevronDown className="text-muted-foreground size-3.5" aria-hidden />
          </button>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          className="w-[min(22rem,calc(100vw-2rem))] p-0"
          onOpenAutoFocus={(e) => e.preventDefault()}
        >
          {open ? (
            <CountryList selected={country} pinned={defaultCountry} onPick={pickCountry} />
          ) : null}
        </PopoverContent>
      </Popover>
      <input
        ref={inputRef}
        id={id}
        name={name}
        type="tel"
        inputMode="tel"
        autoComplete={autoComplete}
        disabled={disabled}
        aria-invalid={invalid || undefined}
        placeholder={placeholder ?? examplePhone(country)}
        value={text}
        onChange={(e) => handleText(e.target.value)}
        onPaste={(e) => {
          const pasted = e.clipboardData.getData("text");
          // A whole number pasted: replace what is there instead of splicing it in.
          if (cleanPhoneText(pasted).replace(/\D/g, "").length >= 7) {
            e.preventDefault();
            handleText(pasted);
          }
        }}
        onBlur={() => {
          const parts = parsePhoneInput(text, country);
          setText(formatNational(parts.country, parts.national));
          onBlur?.();
        }}
        className="tabular placeholder:text-muted-foreground h-full w-full min-w-0 rounded-r-lg bg-transparent px-3 text-base outline-none md:text-sm"
      />
    </div>
  );
}

function coarsePointer(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches;
}

function Flag({ code, className }: { code: string; className?: string }) {
  return (
    <span aria-hidden className={cn("font-flag text-lg leading-none", className)}>
      {flagEmoji(code)}
    </span>
  );
}

/** Searchable list of every country: by name, ISO code or calling code ("india", "IN", "91", "+91"). */
function CountryList({
  selected,
  pinned,
  onPick,
}: {
  selected: CountryCode;
  pinned: CountryCode;
  onPick: (c: CountryCode) => void;
}) {
  const listRef = React.useRef<HTMLDivElement>(null);
  const { top, rest } = React.useMemo(() => {
    let names: Intl.DisplayNames | null = null;
    try {
      names = new Intl.DisplayNames([navigator.language || "en", "en"], { type: "region" });
    } catch {
      names = null;
    }
    const all = COUNTRIES.map((c) => ({ ...c, name: names?.of(c.code) ?? c.code })).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    const browserRegion = (navigator.language || "").split("-")[1]?.toUpperCase();
    const pinnedCodes = [pinned, isCountryCode(browserRegion) ? browserRegion : null].filter(
      (c, i, arr): c is CountryCode => !!c && arr.indexOf(c) === i,
    );
    return {
      top: pinnedCodes.map((code) => all.find((c) => c.code === code)!).filter(Boolean),
      rest: all,
    };
  }, [pinned]);

  // Open with the current country in view.
  React.useEffect(() => {
    const frame = requestAnimationFrame(() => {
      listRef.current
        ?.querySelector(`[data-country="${selected}"]:not([data-pinned])`)
        ?.scrollIntoView({ block: "center", behavior: "instant" });
    });
    return () => cancelAnimationFrame(frame);
  }, [selected]);

  const item = (c: (typeof rest)[number], isPinned = false) => (
    <CommandItem
      key={`${isPinned ? "p" : "a"}-${c.code}`}
      value={`${isPinned ? "pinned " : ""}${c.name} ${c.code} +${c.dial}`}
      keywords={[c.code, c.dial, `+${c.dial}`]}
      data-country={c.code}
      data-pinned={isPinned || undefined}
      data-checked={c.code === selected}
      onSelect={() => onPick(c.code)}
      className="gap-3 py-2"
    >
      <Flag code={c.code} />
      <span className="min-w-0 flex-1 truncate">{c.name}</span>
      <span className="tabular text-muted-foreground text-xs">+{c.dial}</span>
    </CommandItem>
  );

  return (
    <Command>
      {/* On phones, opening the keyboard would hide the list, so search gets focus only with a mouse. */}
      <CommandInput placeholder="Search country or code (e.g. 91)" autoFocus={!coarsePointer()} />
      <CommandList
        ref={listRef}
        className="max-h-[min(55vh,20rem)] overscroll-contain scroll-smooth [-webkit-overflow-scrolling:touch]"
      >
        <CommandEmpty>No country found.</CommandEmpty>
        {top.length ? (
          <>
            <CommandGroup heading="Suggested">{top.map((c) => item(c, true))}</CommandGroup>
            <CommandSeparator />
          </>
        ) : null}
        <CommandGroup heading="All countries">{rest.map((c) => item(c))}</CommandGroup>
      </CommandList>
    </Command>
  );
}
