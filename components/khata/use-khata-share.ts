"use client";

import { useSyncExternalStore } from "react";
import { khataShareTokenAction } from "@/lib/khata/actions";
import { isMessageLanguage, khataLink, type MessageLanguage } from "@/lib/khata/messages";
import { whatsappUrl } from "@/lib/pos/share";

const LANG_KEY = "sethly.khata.lang";
const listeners = new Set<() => void>();
// Kept in memory too, so the choice works where localStorage is blocked.
let chosen: MessageLanguage | null = null;

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

function readLanguage(): MessageLanguage {
  if (chosen) return chosen;
  try {
    const saved = window.localStorage.getItem(LANG_KEY);
    return isMessageLanguage(saved) ? saved : "en";
  } catch {
    return "en";
  }
}

/** The message language the shop used last time (kept on this device). */
export function useMessageLanguage(): [MessageLanguage, (lang: MessageLanguage) => void] {
  const lang = useSyncExternalStore(subscribe, readLanguage, () => "en" as MessageLanguage);
  return [
    lang,
    (next) => {
      chosen = next;
      try {
        window.localStorage.setItem(LANG_KEY, next);
      } catch {
        // Not saved on this device; kept for this visit.
      }
      for (const listener of listeners) listener();
    },
  ];
}

/**
 * Opens WhatsApp (wa.me, no API) with a message that carries the customer's
 * khata link. The tab is opened on the tap itself, so the browser does not
 * block it while the link is fetched; without a link the message goes anyway.
 */
export async function sendKhataWhatsApp(opts: {
  customerId: string;
  phone: string | null;
  text: (link: string | null) => string;
}): Promise<void> {
  const tab = window.open("about:blank", "_blank");
  let link: string | null = null;
  try {
    const result = await khataShareTokenAction(opts.customerId);
    if (result.ok) link = khataLink(window.location.origin, result.data.token);
  } catch {
    // Offline: send without the link.
  }
  const url = whatsappUrl(opts.text(link), opts.phone);
  if (tab) tab.location.href = url;
  else window.location.assign(url);
}
