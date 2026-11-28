/**
 * Helpers for turning untrusted remote data into text that is safe to show a
 * model: every string that comes off the wire is stripped of control
 * characters and bounded before it is echoed.
 */

const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;

/** Strip control characters (keeping tab/newline out of single-line fields). */
export function cleanText(value: unknown, maxLength: number): string {
  if (typeof value !== "string") return "";
  const stripped = value.replace(CONTROL_CHARS, "").replace(/[\r\n\t]+/g, " ");
  return stripped.length > maxLength ? `${stripped.slice(0, maxLength)}…` : stripped;
}

/**
 * Display a URL that came from a remote offer. It is shown as text only —
 * nothing in this module ever requests it. Credentials are dropped and the
 * string is bounded.
 */
export function displayUrl(value: unknown, maxLength = 200): string {
  const raw = cleanText(value, 2048);
  if (raw === "") return "";
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return cleanText(raw, maxLength);
    }
    parsed.username = "";
    parsed.password = "";
    const shown = parsed.toString();
    return shown.length > maxLength ? `${shown.slice(0, maxLength)}…` : shown;
  } catch {
    return cleanText(raw, maxLength);
  }
}

/**
 * Format an integer atomic amount for display. Uses BigInt so a hostile
 * 400-digit amount string cannot be rounded or overflowed.
 */
export function formatAtomic(amount: string, decimals: number): string | undefined {
  if (!/^(0|[1-9][0-9]*)$/.test(amount)) return undefined;
  const scale = 10n ** BigInt(decimals);
  const value = BigInt(amount);
  const whole = value / scale;
  const fraction = value % scale;
  if (fraction === 0n) return whole.toString();
  const padded = fraction.toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${whole.toString()}.${padded}`;
}

/** Millisatoshis to satoshis, same rules as formatAtomic with 3 decimals. */
export function formatMsat(amount: string): string | undefined {
  return formatAtomic(amount, 3);
}
