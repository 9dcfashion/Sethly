/**
 * This browser's key for the borrowed-PIN check: a random id kept in localStorage, sent
 * with the approvals bell's ping and with a PIN typed on this screen. Not a secret and
 * not a login: it only tells "the manager's PIN was typed on the till while the manager
 * had the app open on another device". Browser only.
 */
const KEY = "sethly.device-key";

export function deviceKey(): string | null {
  if (typeof window === "undefined") return null;
  try {
    let key = window.localStorage.getItem(KEY);
    if (!key || key.length < 8) {
      key = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      window.localStorage.setItem(KEY, key);
    }
    return key;
  } catch {
    return null;
  }
}

/** "Android phone", "iPad", "Windows computer": how the device is named in the log. */
export function deviceLabel(userAgent: string = typeof navigator === "undefined" ? "" : navigator.userAgent): string {
  const ua = userAgent.toLowerCase();
  const kind = /ipad|tablet/.test(ua) || (/android/.test(ua) && !/mobile/.test(ua)) ? "tablet" : /mobi|iphone|android/.test(ua) ? "phone" : "computer";
  const os = /iphone|ipad|mac os/.test(ua) ? (kind === "computer" ? "Mac" : "Apple") : /android/.test(ua) ? "Android" : /windows/.test(ua) ? "Windows" : /linux/.test(ua) ? "Linux" : "";
  return `${os ? `${os} ` : ""}${kind}`.replace(/^\w/, (c) => c.toUpperCase());
}

/**
 * Both, for a request body. The label ends with 4 characters of the key, so two tills of the
 * same kind ("Windows computer 3F9A" and "Windows computer 81C2") read differently in the log.
 */
export function deviceInfo(): { device_key: string | null; device_label: string | null } {
  const key = deviceKey();
  return { device_key: key, device_label: key ? `${deviceLabel()} ${key.replace(/[^a-z0-9]/gi, "").slice(0, 4).toUpperCase()}` : null };
}
