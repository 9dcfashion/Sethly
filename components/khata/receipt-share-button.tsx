"use client";

import { useState } from "react";
import { useMessageLanguage } from "./use-khata-share";
import { Loader2, MessageCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { khataShareTokenAction } from "@/lib/khata/actions";
import { MESSAGE_LANGUAGES, isMessageLanguage, khataLink, receiptMessage, type ReceiptMessageInput } from "@/lib/khata/messages";
import { whatsappUrl } from "@/lib/pos/share";

/**
 * Sends a payment receipt on WhatsApp (wa.me, no API needed), with the
 * customer's khata link. A blank tab is opened on the tap itself so the
 * browser does not block it while the link is fetched.
 */
export function ReceiptShareButton({
  customerId,
  phone,
  message,
}: {
  customerId: string;
  phone: string | null;
  message: Omit<ReceiptMessageInput, "link">;
}) {
  const [lang, setLang] = useMessageLanguage();
  const [busy, setBusy] = useState(false);

  async function share() {
    if (busy) return;
    setBusy(true);
    const tab = window.open("about:blank", "_blank");
    let link: string | null = null;
    try {
      const result = await khataShareTokenAction(customerId);
      if (result.ok) link = khataLink(window.location.origin, result.data.token);
    } catch {
      // Offline or the link could not be made: send the receipt without it.
    }
    const url = whatsappUrl(receiptMessage({ ...message, link }, lang), phone);
    if (tab) tab.location.href = url;
    else window.location.assign(url);
    setBusy(false);
  }

  return (
    <div className="no-print flex flex-wrap items-center justify-center gap-2 px-3 py-2">
      <label className="sr-only" htmlFor="receipt-share-lang">
        Message language
      </label>
      <select
        id="receipt-share-lang"
        value={lang}
        onChange={(e) => isMessageLanguage(e.target.value) && setLang(e.target.value)}
        className="h-9 rounded-lg border bg-background px-2 text-sm"
      >
        {MESSAGE_LANGUAGES.map((l) => (
          <option key={l.key} value={l.key}>
            {l.label}
          </option>
        ))}
      </select>
      <Button type="button" variant="outline" onClick={share} disabled={busy} aria-busy={busy}>
        {busy ? <Loader2 className="animate-spin" aria-hidden /> : <MessageCircle aria-hidden />}
        Send on WhatsApp
      </Button>
    </div>
  );
}
