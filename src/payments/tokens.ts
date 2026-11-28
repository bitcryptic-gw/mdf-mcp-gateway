/**
 * One-time confirm tokens.
 *
 * A priced fetch returns a quote and a token; the caller pays by calling again
 * with that token. The token is 128 random bits, single-use, and bound to the
 * URL, the chosen rail and the hash of the canonical `accepts[]` entry, so a
 * token issued for one quote cannot be replayed against another.
 *
 * Tokens live in memory only: a restart voids every outstanding quote, which is
 * the safe direction. Comparisons are timing-safe, including the "already used"
 * check, and the live set is bounded so a hostile client cannot grow it without
 * limit by asking for quotes.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";

export const TOKEN_TTL_MS = 120_000;
const MAX_LIVE = 256;
const MAX_USED = 256;

export type TokenRecord = {
  url: string;
  /** `scheme:network`, the rail the quote was for. */
  rail: string;
  offerHash: string;
  /** The offer's numbers at quote time, for reporting what changed. */
  quoted: { network: string; asset: string; amount: string; payTo: string };
  expiresAt: number;
};

export type ConsumeResult =
  | { ok: true; record: TokenRecord }
  | { ok: false; reason: "unknown" | "expired" | "used" };

function equals(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export class ConfirmTokens {
  readonly #now: () => number;
  #live: Array<{ token: string; record: TokenRecord }> = [];
  #used: string[] = [];

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /** Number of live (unexpired, unused) tokens. */
  get size(): number {
    this.#prune();
    return this.#live.length;
  }

  #prune(): void {
    const now = this.#now();
    this.#live = this.#live.filter((entry) => entry.record.expiresAt > now);
  }

  issue(record: Omit<TokenRecord, "expiresAt">, expiresAt: number): string {
    this.#prune();
    while (this.#live.length >= MAX_LIVE) this.#live.shift();
    const token = randomBytes(16).toString("hex");
    this.#live.push({ token, record: { ...record, expiresAt } });
    return token;
  }

  consume(token: string, url: string): ConsumeResult {
    const normalised = token.trim();
    if (normalised === "") return { ok: false, reason: "unknown" };

    let matched: { token: string; record: TokenRecord } | undefined;
    for (const entry of this.#live) {
      if (equals(entry.token, normalised)) matched = entry;
    }
    if (matched) {
      this.#live = this.#live.filter((entry) => entry !== matched);
      this.#used.push(matched.token);
      if (this.#used.length > MAX_USED) this.#used.shift();
      if (matched.record.expiresAt <= this.#now()) return { ok: false, reason: "expired" };
      if (matched.record.url !== url) return { ok: false, reason: "unknown" };
      return { ok: true, record: matched.record };
    }

    for (const used of this.#used) {
      if (equals(used, normalised)) return { ok: false, reason: "used" };
    }
    return { ok: false, reason: "unknown" };
  }
}
