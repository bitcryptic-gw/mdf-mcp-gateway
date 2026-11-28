/**
 * The recent-payment check: a page the gateway settled moments ago is not paid
 * for a second time without the caller saying so.
 *
 * The ledger half is tested here directly; the flow half (what each mode does
 * with the answer) is next to it, against a mocked server.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { mdfFetch } from "../../src/mdf-fetch.ts";
import { allText } from "../helpers.ts";
import { FileKeySigner } from "../../src/payments/signer.ts";
import { Ledger, LedgerError } from "../../src/payments/ledger.ts";
import type { LedgerStatus } from "../../src/payments/ledger.ts";
import { offerHashOf } from "../../src/payments/policy.ts";
import type { AcceptEntry } from "../../src/offer.ts";
import {
  DEMO,
  MAINNET_URL,
  TESTNET_URL,
  TEST_KEY,
  TX_HASH,
  decodeSignature,
  extractToken,
  fakeClock,
  ledgerEntries,
  makeRuntime,
  mdfJsonResponse,
  mockServer,
  offerBody,
  offerResponse,
  paidResponse,
  seedLedger,
  signedEntry,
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

const DISCOVERY = `${DEMO}/mdf.json`;

function serverThatPays(): ReturnType<typeof mockServer> {
  return mockServer({
    [DISCOVERY]: mdfJsonResponse,
    [TESTNET_URL]: (init) =>
      new Headers(init?.headers).get("payment-signature") ? paidResponse() : offerResponse(),
  });
}

/** The ledger as written: settled 30 s before "now", with a tx. */
function seedSettled(
  payments: { ledgerPath: string },
  clock: ReturnType<typeof fakeClock>,
  overrides: { url?: string; offerHash?: string; ageMs?: number; status?: LedgerStatus } = {}
): void {
  seedLedger(payments.ledgerPath, [
    line({
      attempt: "paid01",
      status: overrides.status ?? "settled",
      ts: new Date(clock.now() - (overrides.ageMs ?? 30_000)).toISOString(),
      url: overrides.url ?? TESTNET_URL,
      offerHash: overrides.offerHash ?? OFFER_HASH,
      txHash: TX_HASH,
    }),
  ]);
}

describe("a page paid for recently", () => {
  test("confirm mode warns, still issues a token, and that token still pays", async () => {
    const clock = fakeClock();
    const payments = makeRuntime({ clock });
    seedSettled(payments, clock);
    const server = serverThatPays();

    const quoteText = allText(
      await mdfFetch(TESTNET_URL, { fetchImpl: server.fetchImpl, payments: payments.runtime })
    );

    // The warning opens the quote and names the earlier payment.
    expect(quoteText.startsWith("mdf_fetch: this page was already paid for 30 seconds ago")).toBe(
      true
    );
    expect(quoteText).toContain(TESTNET_URL);
    expect(quoteText).toContain("amount: 0.001 USDC (1000 atomic units, 6 decimals) on eip155:84532 [testnet]");
    expect(quoteText).toContain(`tx: ${TX_HASH}`);
    expect(quoteText).toContain("attempt: paid01");
    expect(quoteText).toContain("Paying again buys the same page a second time");
    // …and the quote itself is still there, with a token.
    expect(quoteText).toContain("quote — exact on eip155:84532 [testnet]");
    expect(quoteText.indexOf("already paid for")).toBeLessThan(quoteText.indexOf("quote —"));

    // Nothing has been paid by quoting.
    expect(server.paymentHeaders(TESTNET_URL)).toEqual([]);

    const token = extractToken(quoteText);
    const paid = allText(
      await mdfFetch(TESTNET_URL, {
        fetchImpl: server.fetchImpl,
        payments: payments.runtime,
        confirmToken: token,
      })
    );

    expect(paid).toContain("# Paid content");
    expect(paid).toContain(`tx: ${TX_HASH}`);
    expect(paid).toContain("= settled");
    // A deliberate second purchase: one signature, one new settled attempt.
    expect(server.paymentHeaders(TESTNET_URL).length).toBe(1);
    const entries = ledgerEntries(payments.ledgerPath);
    expect(entries.map((e) => e.status)).toEqual(["settled", "signed", "settled"]);
    expect(entries.filter((e) => e.status === "signed").length).toBe(1);
  });

  test("auto mode falls back to the confirm flow and signs nothing", async () => {
    const clock = fakeClock();
    const payments = makeRuntime({ mode: "auto", clock });
    seedSettled(payments, clock);
    const server = serverThatPays();
    const before = readFileSync(payments.ledgerPath, "utf8");

    const text = allText(
      await mdfFetch(TESTNET_URL, { fetchImpl: server.fetchImpl, payments: payments.runtime })
    );

    expect(text.startsWith("mdf_fetch: this page was already paid for 30 seconds ago")).toBe(true);
    expect(text).toContain(`tx: ${TX_HASH}`);
    expect(text).toContain("quote — exact on eip155:84532 [testnet]");
    expect(text).toContain("Nothing has been paid yet");
    expect(extractToken(text)).toMatch(/^[0-9a-f]{32}$/);

    // Nothing was signed and nothing was sent: no payment header, and the
    // ledger is byte-for-byte what it was.
    expect(server.paymentHeaders(TESTNET_URL)).toEqual([]);
    expect(readFileSync(payments.ledgerPath, "utf8")).toBe(before);
  });

  test("a duplicate outside the window gets no warning, and auto mode pays", async () => {
    const clock = fakeClock();
    const payments = makeRuntime({ mode: "auto", clock });
    seedSettled(payments, clock, { ageMs: 601_000 });
    const server = serverThatPays();

    const text = allText(
      await mdfFetch(TESTNET_URL, { fetchImpl: server.fetchImpl, payments: payments.runtime })
    );

    expect(text).not.toContain("already paid for");
    expect(text).toContain("# Paid content");
    expect(server.paymentHeaders(TESTNET_URL).length).toBe(1);
    expect(ledgerEntries(payments.ledgerPath).map((e) => e.status)).toEqual([
      "settled",
      "signed",
      "settled",
    ]);
  });

  test("recent_paid_window_s: 0 turns the check off", async () => {
    const clock = fakeClock();
    const payments = makeRuntime({ mode: "auto", clock, raw: { recent_paid_window_s: 0 } });
    seedSettled(payments, clock, { ageMs: 1_000 });
    const server = serverThatPays();

    const text = allText(
      await mdfFetch(TESTNET_URL, { fetchImpl: server.fetchImpl, payments: payments.runtime })
    );

    expect(text).not.toContain("already paid for");
    expect(text).toContain("# Paid content");
    expect(server.paymentHeaders(TESTNET_URL).length).toBe(1);
  });

  test("a different offer hash for the same URL gets no warning", async () => {
    const clock = fakeClock();
    const payments = makeRuntime({ mode: "auto", clock });
    const changed = offerHashOf({
      ...(offerBody().accepts as AcceptEntry[])[0],
      amount: "2000",
    } as AcceptEntry);
    seedSettled(payments, clock, { offerHash: changed });
    const server = serverThatPays();

    const text = allText(
      await mdfFetch(TESTNET_URL, { fetchImpl: server.fetchImpl, payments: payments.runtime })
    );

    expect(text).not.toContain("already paid for");
    expect(text).toContain("# Paid content");
    expect(server.paymentHeaders(TESTNET_URL).length).toBe(1);
  });

  test("a different URL gets no warning", async () => {
    const clock = fakeClock();
    const payments = makeRuntime({ mode: "auto", clock });
    seedSettled(payments, clock, { url: ELSEWHERE });
    const server = serverThatPays();

    const text = allText(
      await mdfFetch(TESTNET_URL, { fetchImpl: server.fetchImpl, payments: payments.runtime })
    );

    expect(text).not.toContain("already paid for");
    expect(text).toContain("# Paid content");
    expect(server.paymentHeaders(TESTNET_URL).length).toBe(1);
  });

  test("a failed attempt gets no warning", async () => {
    const clock = fakeClock();
    const payments = makeRuntime({ mode: "auto", clock });
    seedSettled(payments, clock, { status: "failed" });
    const server = serverThatPays();

    const text = allText(
      await mdfFetch(TESTNET_URL, { fetchImpl: server.fetchImpl, payments: payments.runtime })
    );

    expect(text).not.toContain("already paid for");
    expect(text).toContain("# Paid content");
    expect(server.paymentHeaders(TESTNET_URL).length).toBe(1);
  });

  test("an unknown attempt still takes the in-flight reuse path, unchanged", async () => {
    const clock = fakeClock();
    const payments = makeRuntime({ mode: "auto", clock });
    const payload = await FileKeySigner.fromKey(TEST_KEY).signExactPayment({
      scheme: "exact",
      network: "eip155:84532",
      amount: "1000",
      asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      payTo: "0xa7D911138322aF8823642beA2b174dFaC2725fB7",
      maxTimeoutSeconds: 300,
      extra: { assetTransferMethod: "eip3009", name: "USDC", version: "2" },
    });
    seedLedger(payments.ledgerPath, [
      signedEntry({
        attempt: "inflight01",
        ts: new Date(clock.now() - 60_000).toISOString(),
        url: TESTNET_URL,
        offerHash: OFFER_HASH,
        payload,
      }),
      line({ attempt: "inflight01", status: "unknown", ts: new Date(clock.now() - 59_000).toISOString() }),
    ]);
    const server = serverThatPays();

    const text = allText(
      await mdfFetch(TESTNET_URL, { fetchImpl: server.fetchImpl, payments: payments.runtime })
    );

    // No warning: an unknown attempt is not a known payment. The payload is
    // reused, exactly as before this change.
    expect(text).not.toContain("already paid for");
    expect(text).toContain("= settled");
    const sent = decodeSignature(server.paymentHeaders(TESTNET_URL)[0]);
    expect(sent.payload.signature).toBe(payload.payload.signature);
    expect(sent.payload.authorization.nonce).toBe(payload.payload.authorization.nonce);
    expect(
      ledgerEntries(payments.ledgerPath).filter((e) => e.status === "signed").length
    ).toBe(1);
  });

  test("an unreadable ledger is still a refusal in both modes", async () => {
    for (const mode of ["confirm", "auto"] as const) {
      const clock = fakeClock();
      const payments = makeRuntime({ mode, clock });
      writeFileSync(payments.ledgerPath, "this is not a ledger entry\n", { mode: 0o600 });
      const server = serverThatPays();

      const text = allText(
        await mdfFetch(TESTNET_URL, { fetchImpl: server.fetchImpl, payments: payments.runtime })
      );

      expect(text).toContain("payment refused");
      expect(text).toContain("check: ledger");
      expect(text).not.toContain("already paid for");
      expect(server.paymentHeaders(TESTNET_URL)).toEqual([]);
    }
  });
});

