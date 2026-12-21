/**
 * Wave 3 (D23 "the owner gets a push"): a phone / desktop notification for an approver while the
 * app is open, even in a background tab. Real push with the app closed needs a push service and
 * keys this app does not have yet; the WhatsApp template (META_WA_APPROVAL_TEMPLATE_NAME) covers
 * that when the business sets it up. Browser only, best effort, never throws.
 */

export type AlertPermission = "granted" | "denied" | "default" | "unsupported";

export function alertPermission(): AlertPermission {
  if (typeof window === "undefined" || typeof Notification === "undefined") return "unsupported";
  return Notification.permission;
}

/** Ask once, from a tap ("Turn on alerts on this phone"). */
export async function askAlertPermission(): Promise<AlertPermission> {
  if (alertPermission() === "unsupported") return "unsupported";
  try {
    return await Notification.requestPermission();
  } catch {
    return alertPermission();
  }
}

/** Show it; tapping it opens `url`. Uses the page first, then the service worker (Android). */
export async function showAlert(title: string, body: string, url = "/app/approvals", tag = "approval-request"): Promise<boolean> {
  if (alertPermission() !== "granted") return false;
  try {
    const n = new Notification(title, { body, tag });
    n.onclick = () => {
      window.focus();
      window.location.assign(url);
      n.close();
    };
    return true;
  } catch {
    // Android Chrome only shows notifications through a service worker.
  }
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    if (!reg) return false;
    await reg.showNotification(title, { body, tag, data: { url } });
    return true;
  } catch {
    return false;
  }
}
