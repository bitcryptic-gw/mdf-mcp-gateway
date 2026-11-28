/**
 * The ledger: an append-only JSONL file, mode 0600.
 *
 * It is the only durable record of what this gateway did with money, and it does
 * three jobs:
 *
 *   1. **Budget.** The period budget is computed from it, so a restart cannot
 *      reset the day.
 *   2. **Never pay twice.** A signed payload is written *before* it is sent. If
 *      the process dies mid-request the entry stays `signed` (in flight) and the
 *      same payload is reused rather than a second authorization signed.
 *   3. **Audit.** Every entry carries the URL, host, network, asset, atomic
 *      amount, `payTo`, the offer hash and a status.
 *   4. **Not paying twice for the same page.** A page settled recently for the
 *      same URL and offer is reported to the payment flow, which warns instead
 *      of paying again — see `findRecentSettled()`.
 *
 * Two entries per attempt: a `signed` entry carrying the payload, then an
 * outcome entry (`settled`, `failed` or `unknown`) carrying the tx hash when
 * there is one. The outcome entry repeats the terms so a single line is still
 * meaningful on its own.
 *
 * No key material is ever written. The payload is single-use authorisation
 * material bound to one nonce, not a secret.
 */

import {
  appendFileSync,
  chmodSync,
  existsSync,
  openSync,
  closeSync,
  readFileSync,
  statSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import type { SignedPayment } from "./types.ts";

export type LedgerStatus = "signed" | "settled" | "failed" | "unknown";
export type OutcomeStatus = Exclude<LedgerStatus, "signed">;

export type LedgerEntry = {
  v: 1;
  attempt: string;
  ts: string;
  url: string;
  host: string;
  network: string;
  asset: string;
  amount: string;
  payTo: string;
  offerHash: string;
  status: LedgerStatus;
  /** Present on the `signed` entry only. */
  payload?: SignedPayment;
  txHash?: string;
  detail?: string;
};

export type SignedEntryInput = Omit<
  LedgerEntry,
  "v" | "attempt" | "ts" | "status" | "payload" | "txHash" | "detail"
> & { payload: SignedPayment };

/** A settled attempt, as the recent-payment check reports it. */
export type SettledPayment = {
  attempt: string;
  /** ISO timestamp of the `settled` entry. */
  ts: string;
  amount: string;
  network: string;
  asset: string;
  payTo: string;
  txHash?: string;
};

const DAY_MS = 86_400_000;

export function newAttemptId(): string {
  return randomBytes(8).toString("hex");
}

/** Start of the current UTC day, in ms. */
export function periodStart(nowMs: number): number {
  return Math.floor(nowMs / DAY_MS) * DAY_MS;
}

export class LedgerError extends Error {}

export class Ledger {
  readonly path: string;
  readonly #now: () => number;

  constructor(path: string, now: () => number = Date.now) {
    this.path = path;
    this.#now = now;
    this.#ensureFile();
  }

  #ensureFile(): void {
    if (existsSync(this.path)) {
      const stat = statSync(this.path);
      if (!stat.isFile()) throw new LedgerError(`ledger ${this.path} is not a regular file`);
      try {
        // A ledger readable by anyone else leaks payment history; tighten it
        // rather than refusing, unless that is not possible.
        chmodSync(this.path, 0o600);
      } catch {
        throw new LedgerError(`ledger ${this.path} could not be made mode 0600`);
      }
      return;
    }
    try {
      closeSync(openSync(this.path, "a", 0o600));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new LedgerError(`ledger ${this.path} could not be created: ${message}`);
    }
  }

  /** Every readable entry, in file order. A torn final line is tolerated; anything else is not. */
  read(): LedgerEntry[] {
    let text: string;
    try {
      text = readFileSync(this.path, "utf8");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new LedgerError(`ledger ${this.path} could not be read: ${message}`);
    }
    if (text === "") return [];

    const lines = text.split("\n");
    const torn = text.endsWith("\n") ? -1 : lines.length - 1;
    if (text.endsWith("\n")) lines.pop();
    const entries: LedgerEntry[] = [];
    for (const [index, line] of lines.entries()) {
      if (line.trim() === "") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        // A crash mid-append can leave a partial last line with no newline.
        if (index === torn) continue;
        throw new LedgerError(
          `ledger ${this.path} line ${index + 1} is not valid JSON: refusing to compute a ` +
            "budget from a file it cannot read"
        );
      }
      const entry = parsed as LedgerEntry;
      if (
        entry === null ||
        typeof entry !== "object" ||
        typeof entry.attempt !== "string" ||
        typeof entry.amount !== "string" ||
        typeof entry.status !== "string"
      ) {
        throw new LedgerError(`ledger ${this.path} line ${index + 1} is not a ledger entry`);
      }
      entries.push(entry);
    }
    return entries;
  }

  #append(entry: LedgerEntry): void {
    try {
      appendFileSync(this.path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new LedgerError(`ledger ${this.path} could not be appended to: ${message}`);
    }
  }

  /** Write the intent to pay, with the payload, before anything is sent. */
  appendSigned(input: SignedEntryInput): { attempt: string; ts: string } {
    const attempt = newAttemptId();
    const ts = new Date(this.#now()).toISOString();
    this.#append({ v: 1, attempt, ts, status: "signed", ...input });
    return { attempt, ts };
  }

  appendOutcome(
    attempt: string,
    status: OutcomeStatus,
    terms: Omit<LedgerEntry, "v" | "attempt" | "ts" | "status" | "payload" | "txHash" | "detail">,
    extra: { txHash?: string; detail?: string } = {}
  ): void {
    const ts = new Date(this.#now()).toISOString();
    this.#append({
      v: 1,
      attempt,
      ts,
      status,
      ...terms,
      ...(extra.txHash ? { txHash: extra.txHash } : {}),
      ...(extra.detail ? { detail: extra.detail } : {}),
    });
  }

  /** Latest status per attempt, in first-seen order. */
  #latest(): Map<string, LedgerEntry> {
    const latest = new Map<string, LedgerEntry>();
    for (const entry of this.read()) {
      const previous = latest.get(entry.attempt);
      // Later lines win; a `signed` entry never overrides an outcome.
      if (!previous || previous.status === "signed") latest.set(entry.attempt, entry);
      else if (entry.status !== "signed") latest.set(entry.attempt, entry);
    }
    return latest;
  }

  /**
   * Atomic units committed in the current UTC day.
   *
   * `signed` counts (it may be in flight), `unknown` counts (money may have
   * moved), `settled` counts. `failed` does not: the payment was refused and
   * nothing was drawn down.
   */
  used(): bigint {
    let total = 0n;
    const start = periodStart(this.#now());
    for (const entry of this.#latest().values()) {
      if (entry.status === "failed") continue;
      const at = Date.parse(entry.ts);
      if (!Number.isFinite(at) || at < start) continue;
      try {
        total += BigInt(entry.amount);
      } catch {
        throw new LedgerError(`ledger ${this.path} has a non-numeric amount for ${entry.attempt}`);
      }
    }
    return total;
  }

  /**
   * A payload already signed for this URL and offer that is still inside the
   * offer's timeout, so it can be re-sent instead of signing a second time.
   */
  findReusable(
    url: string,
    offerHash: string,
    maxAgeSeconds: number
  ): { attempt: string; payload: SignedPayment } | undefined {
    const nowMs = this.#now();
    const latest = this.#latest();
    for (const entry of this.read()) {
      if (entry.status !== "signed" || !entry.payload) continue;
      if (entry.url !== url || entry.offerHash !== offerHash) continue;
      const current = latest.get(entry.attempt);
      if (!current || (current.status !== "signed" && current.status !== "unknown")) continue;
      const at = Date.parse(entry.ts);
      if (!Number.isFinite(at) || nowMs - at > maxAgeSeconds * 1000) continue;
      return { attempt: entry.attempt, payload: entry.payload };
    }
    return undefined;
  }

  /**
   * The most recent attempt for this URL and offer whose **latest** status is
   * `settled`, if it settled within `windowSeconds`.
   *
   * This is the "you just paid for this" check. It is deliberately narrower
   * than the budget: a different offer hash (a changed price, `payTo` or rail)
   * is a different purchase, a `failed` attempt settles nothing, and an
   * `unknown` one is the in-flight rule's business, not this one's. A window of
   * zero turns the check off. A ledger that cannot be read throws, as `used()`
   * does, so a caller can refuse rather than assume nothing was paid.
   */
  findRecentSettled(
    url: string,
    offerHash: string,
    windowSeconds: number
  ): SettledPayment | undefined {
    if (windowSeconds <= 0) return undefined;
    const nowMs = this.#now();
    let found: { entry: LedgerEntry; at: number } | undefined;
    for (const entry of this.#latest().values()) {
      if (entry.status !== "settled") continue;
      if (entry.url !== url || entry.offerHash !== offerHash) continue;
      const at = Date.parse(entry.ts);
      if (!Number.isFinite(at) || nowMs - at > windowSeconds * 1000) continue;
      if (!found || at > found.at) found = { entry, at };
    }
    if (!found) return undefined;
    return {
      attempt: found.entry.attempt,
      ts: found.entry.ts,
      amount: found.entry.amount,
      network: found.entry.network,
      asset: found.entry.asset,
      payTo: found.entry.payTo,
      ...(found.entry.txHash ? { txHash: found.entry.txHash } : {}),
    };
  }
}
