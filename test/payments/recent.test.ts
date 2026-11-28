/**
 * The recent-payment check: a page the gateway settled moments ago is not paid
 * for a second time without the caller saying so.
 *
 * The ledger half is tested here directly; the flow half (what each mode does
 * with the answer) is next to it, against a mocked server.
 */

import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { Ledger, LedgerError } from "../../src/payments/ledger.ts";
import type { LedgerStatus } from "../../src/payments/ledger.ts";
import { offerHashOf } from "../../src/payments/policy.ts";
import type { AcceptEntry } from "../../src/offer.ts";
import {
  DEMO,
  MAINNET_URL,
  TESTNET_URL,
  TX_HASH,
  fakeClock,
  offerBody,
  seedLedger,
  tempDir,
} from "./helpers.ts";

const OFFER_HASH = offerHashOf((offerBody().accepts as AcceptEntry[])[0]);
const ELSEWHERE = `${DEMO}/showcase/dual-rail`;

/** One ledger line, the shape the gateway writes. */
function line(args: {
  attempt: string;
  status: LedgerStatus;
  ts: string;
  url?: string;
  offerHash?: string;
  txHash?: string;
}): Record<string, unknown> {
  return {
    v: 1,
    attempt: args.attempt,
    ts: args.ts,
    url: args.url ?? TESTNET_URL,
    host: new URL(args.url ?? TESTNET_URL).hostname,
    network: "eip155:84532",
    asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    amount: "1000",
    payTo: "0xa7D911138322aF8823642beA2b174dFaC2725fB7",
    offerHash: args.offerHash ?? OFFER_HASH,
    status: args.status,
    ...(args.txHash ? { txHash: args.txHash } : {}),
  };
}

function ledgerWith(entries: Array<Record<string, unknown>>, clock = fakeClock()): Ledger {
  const path = `${tempDir()}/ledger.jsonl`;
  seedLedger(path, entries);
  return new Ledger(path, clock.now);
}

describe("findRecentSettled", () => {
  test("a settled attempt inside the window is reported with its terms", () => {
    const clock = fakeClock();
    const settledAt = new Date(clock.now() - 30_000).toISOString();
    const ledger = ledgerWith(
      [line({ attempt: "a1", status: "settled", ts: settledAt, txHash: TX_HASH })],
      clock
    );

    const found = ledger.findRecentSettled(TESTNET_URL, OFFER_HASH, 600);
    expect(found).toBeDefined();
    expect(found?.attempt).toBe("a1");
    expect(found?.ts).toBe(settledAt);
    expect(found?.amount).toBe("1000");
    expect(found?.network).toBe("eip155:84532");
    expect(found?.txHash).toBe(TX_HASH);
  });

  test("the settled line wins over its own signed line", () => {
    const clock = fakeClock();
    const ledger = ledgerWith(
      [
        line({
          attempt: "a1",
          status: "signed",
          ts: new Date(clock.now() - 31_000).toISOString(),
        }),
        line({
          attempt: "a1",
          status: "settled",
          ts: new Date(clock.now() - 30_000).toISOString(),
          txHash: TX_HASH,
        }),
      ],
      clock
    );
    expect(ledger.findRecentSettled(TESTNET_URL, OFFER_HASH, 600)?.attempt).toBe("a1");
  });

  test("a settle that was later recorded failed is not a recent payment", () => {
    const clock = fakeClock();
    const ledger = ledgerWith(
      [
        line({ attempt: "a1", status: "settled", ts: new Date(clock.now() - 30_000).toISOString() }),
        line({ attempt: "a1", status: "failed", ts: new Date(clock.now() - 29_000).toISOString() }),
      ],
      clock
    );
    expect(ledger.findRecentSettled(TESTNET_URL, OFFER_HASH, 600)).toBeUndefined();
  });

  test("a payment outside the window is not reported", () => {
    const clock = fakeClock();
    const ledger = ledgerWith(
      [line({ attempt: "a1", status: "settled", ts: new Date(clock.now() - 601_000).toISOString() })],
      clock
    );
    expect(ledger.findRecentSettled(TESTNET_URL, OFFER_HASH, 600)).toBeUndefined();
    // …but it is inside a longer window.
    expect(ledger.findRecentSettled(TESTNET_URL, OFFER_HASH, 900)?.attempt).toBe("a1");
  });

  test("a different offer hash or URL is a different purchase", () => {
    const clock = fakeClock();
    const otherOffer = offerHashOf(
      {
        ...(offerBody().accepts as AcceptEntry[])[0],
        amount: "2000",
      } as AcceptEntry
    );
    const ledger = ledgerWith(
      [
        line({ attempt: "a1", status: "settled", ts: new Date(clock.now() - 30_000).toISOString() }),
        line({
          attempt: "a2",
          status: "settled",
          ts: new Date(clock.now() - 20_000).toISOString(),
          url: ELSEWHERE,
        }),
      ],
      clock
    );
    expect(ledger.findRecentSettled(TESTNET_URL, otherOffer, 600)).toBeUndefined();
    expect(ledger.findRecentSettled(ELSEWHERE, otherOffer, 600)).toBeUndefined();
    expect(ledger.findRecentSettled(MAINNET_URL, OFFER_HASH, 600)).toBeUndefined();
    // The same offer hash at a *different* URL is found only for that URL: the
    // two lines above prove the match for TESTNET_URL is a1 and a1 alone.
    expect(ledger.findRecentSettled(ELSEWHERE, OFFER_HASH, 600)?.attempt).toBe("a2");
  });

  test("failed and unknown attempts are not recent payments", () => {
    const clock = fakeClock();
    const ledger = ledgerWith(
      [
        line({ attempt: "a1", status: "failed", ts: new Date(clock.now() - 30_000).toISOString() }),
        line({ attempt: "a2", status: "unknown", ts: new Date(clock.now() - 20_000).toISOString() }),
      ],
      clock
    );
    expect(ledger.findRecentSettled(TESTNET_URL, OFFER_HASH, 600)).toBeUndefined();
  });

  test("the newest of several matches is reported", () => {
    const clock = fakeClock();
    const ledger = ledgerWith(
      [
        line({ attempt: "old", status: "settled", ts: new Date(clock.now() - 200_000).toISOString() }),
        line({ attempt: "new", status: "settled", ts: new Date(clock.now() - 5_000).toISOString() }),
      ],
      clock
    );
    expect(ledger.findRecentSettled(TESTNET_URL, OFFER_HASH, 600)?.attempt).toBe("new");
  });

  test("a window of zero turns the check off", () => {
    const clock = fakeClock();
    const ledger = ledgerWith(
      [line({ attempt: "a1", status: "settled", ts: new Date(clock.now() - 1_000).toISOString() })],
      clock
    );
    expect(ledger.findRecentSettled(TESTNET_URL, OFFER_HASH, 0)).toBeUndefined();
  });

  test("an unreadable ledger throws rather than reporting no payment", () => {
    const clock = fakeClock();
    const path = `${tempDir()}/ledger.jsonl`;
    writeFileSync(path, "this is not a ledger entry\n", { mode: 0o600 });
    const ledger = new Ledger(path, clock.now);
    expect(() => ledger.findRecentSettled(TESTNET_URL, OFFER_HASH, 600)).toThrow(LedgerError);
  });
});
