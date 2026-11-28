import { describe, expect, test } from "bun:test";
import { mdfFetch } from "../../src/mdf-fetch.ts";
import { allText } from "../helpers.ts";
import { FileKeySigner } from "../../src/payments/signer.ts";
import { offerHashOf } from "../../src/payments/policy.ts";
import type { AcceptEntry } from "../../src/offer.ts";
import {
  DEMO,
  TESTNET_URL,
  TX_HASH,
  decodeSignature,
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
} from "./helpers.ts";

const DISCOVERY = `${DEMO}/mdf.json`;

describe("settlement and retries", () => {
  test("a 402 after payment is reported and never re-signed", async () => {
    const payments = makeRuntime({ mode: "auto" });
    const server = mockServer({
      [DISCOVERY]: mdfJsonResponse,
      [TESTNET_URL]: () => offerResponse(),
    });

    const text = allText(await mdfFetch(TESTNET_URL, { fetchImpl: server.fetchImpl, payments: payments.runtime }));

    expect(text).toContain("the server answered 402 even with the payment attached");
    expect(text).toContain("= failed");
    // One paid request, one signature: no retry, no second signature.
    expect(server.paymentHeaders(TESTNET_URL).length).toBe(1);
    expect(ledgerEntries(payments.runtime.ledger.path).map((e) => e.status)).toEqual([
      "signed",
      "failed",
    ]);
  });

  test("a transport error after sending reuses the same payload once, then stops", async () => {
    const payments = makeRuntime({ mode: "auto" });
    const server = mockServer({
      [DISCOVERY]: mdfJsonResponse,
      [TESTNET_URL]: (init) => {
        if (new Headers(init?.headers).get("payment-signature")) throw new Error("socket hang up");
        return offerResponse();
      },
    });

    const text = allText(await mdfFetch(TESTNET_URL, { fetchImpl: server.fetchImpl, payments: payments.runtime }));

    expect(text).toContain("failed before any answer came back");
    expect(text).toContain("= unknown");
    expect(text).toContain("may or may not have settled");

    const headers = server.paymentHeaders(TESTNET_URL);
    expect(headers.length).toBe(2);
    expect(headers[0]).toBe(headers[1]);
    expect(decodeSignature(headers[0]).payload.authorization.nonce).toBe(
      decodeSignature(headers[1]).payload.authorization.nonce
    );
    expect(ledgerEntries(payments.runtime.ledger.path).map((e) => e.status)).toEqual([
      "signed",
      "unknown",
    ]);
  });

  test("a transport error followed by a 200 settles with the same payload", async () => {
    const payments = makeRuntime({ mode: "auto" });
    let paidAttempts = 0;
    const server = mockServer({
      [DISCOVERY]: mdfJsonResponse,
      [TESTNET_URL]: (init) => {
        if (!new Headers(init?.headers).get("payment-signature")) return offerResponse();
        paidAttempts += 1;
        if (paidAttempts === 1) throw new Error("connection reset");
        return paidResponse();
      },
    });

    const text = allText(await mdfFetch(TESTNET_URL, { fetchImpl: server.fetchImpl, payments: payments.runtime }));

    expect(text).toContain("payment receipt: 0.001 USDC");
    expect(text).toContain(`tx: ${TX_HASH}`);
    const headers = server.paymentHeaders(TESTNET_URL);
    expect(headers.length).toBe(2);
    expect(headers[0]).toBe(headers[1]);
  });

  test("a 5xx is retried once with the same payload", async () => {
    const payments = makeRuntime({ mode: "auto" });
    let paidAttempts = 0;
    const server = mockServer({
      [DISCOVERY]: mdfJsonResponse,
      [TESTNET_URL]: (init) => {
        if (!new Headers(init?.headers).get("payment-signature")) return offerResponse();
        paidAttempts += 1;
        if (paidAttempts === 1) return new Response("upstream broke", { status: 500 });
        return paidResponse();
      },
    });

    const text = allText(await mdfFetch(TESTNET_URL, { fetchImpl: server.fetchImpl, payments: payments.runtime }));
    expect(text).toContain("payment receipt");
    const headers = server.paymentHeaders(TESTNET_URL);
    expect(headers.length).toBe(2);
    expect(headers[0]).toBe(headers[1]);
  });

  test("a 503 with Retry-After is reported and not retried", async () => {
    const payments = makeRuntime({ mode: "auto" });
    const server = mockServer({
      [DISCOVERY]: mdfJsonResponse,
      [TESTNET_URL]: (init) =>
        new Headers(init?.headers).get("payment-signature")
          ? new Response("busy", { status: 503, headers: { "retry-after": "30" } })
          : offerResponse(),
    });

    const text = allText(await mdfFetch(TESTNET_URL, { fetchImpl: server.fetchImpl, payments: payments.runtime }));

    expect(text).toContain("answered 503 (retry after 30)");
    expect(text).toContain("a 503 with Retry-After is reported, not retried");
    expect(text).toContain("= unknown");
    expect(server.paymentHeaders(TESTNET_URL).length).toBe(1);
  });

  test("a signed entry already in the ledger is reused instead of signing again", async () => {
    const clock = fakeClock();
    const payments = makeRuntime({ mode: "auto", clock });
    const offer = offerBody();
    const entry = (offer.accepts as AcceptEntry[])[0];
    const hash = offerHashOf(entry);

    const payload = await FileKeySigner.fromKey(
      "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"
    ).signExactPayment({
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
        offerHash: hash,
        payload,
      }),
    ]);

    const server = mockServer({
      [DISCOVERY]: mdfJsonResponse,
      [TESTNET_URL]: (init) =>
        new Headers(init?.headers).get("payment-signature") ? paidResponse() : offerResponse(),
    });

    const text = allText(await mdfFetch(TESTNET_URL, { fetchImpl: server.fetchImpl, payments: payments.runtime }));

    expect(text).toContain("ledger: attempt inflight01 = settled");
    const sent = decodeSignature(server.paymentHeaders(TESTNET_URL)[0]);
    expect(sent.payload.signature).toBe(payload.payload.signature);
    expect(sent.payload.authorization.nonce).toBe(payload.payload.authorization.nonce);

    const entries = ledgerEntries(payments.ledgerPath);
    expect(entries.filter((e) => e.status === "signed").length).toBe(1);
    expect(entries.map((e) => e.status)).toEqual(["signed", "settled"]);
  });

  test("an in-flight entry outside the offer's timeout is not reused", async () => {
    const clock = fakeClock();
    const payments = makeRuntime({ mode: "auto", clock });
    const entry = (offerBody().accepts as AcceptEntry[])[0];
    const hash = offerHashOf(entry);
    const payload = await FileKeySigner.fromKey(
      "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"
    ).signExactPayment({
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
        attempt: "stale0001",
        ts: new Date(clock.now() - 301_000).toISOString(),
        url: TESTNET_URL,
        offerHash: hash,
        payload,
      }),
    ]);

    const server = mockServer({
      [DISCOVERY]: mdfJsonResponse,
      [TESTNET_URL]: (init) =>
        new Headers(init?.headers).get("payment-signature") ? paidResponse() : offerResponse(),
    });

    const text = allText(await mdfFetch(TESTNET_URL, { fetchImpl: server.fetchImpl, payments: payments.runtime }));

    expect(text).not.toContain("attempt stale0001");
    const sent = decodeSignature(server.paymentHeaders(TESTNET_URL)[0]);
    expect(sent.payload.signature).not.toBe(payload.payload.signature);
  });

  test("a 200 without PAYMENT-RESPONSE is delivered but recorded as unknown", async () => {
    const payments = makeRuntime({ mode: "auto" });
    const server = mockServer({
      [DISCOVERY]: mdfJsonResponse,
      [TESTNET_URL]: (init) =>
        new Headers(init?.headers).get("payment-signature")
          ? paidResponse({ txHash: null })
          : offerResponse(),
    });

    const text = allText(await mdfFetch(TESTNET_URL, { fetchImpl: server.fetchImpl, payments: payments.runtime }));

    expect(text).toContain("# Paid content");
    expect(text).toContain("no readable PAYMENT-RESPONSE header");
    expect(text).toContain("= unknown");
    expect(ledgerEntries(payments.runtime.ledger.path).map((e) => e.status)).toEqual([
      "signed",
      "unknown",
    ]);
  });

  test("a PAYMENT-RESPONSE with a malformed transaction is not shown as a tx", async () => {
    const payments = makeRuntime({ mode: "auto" });
    const server = mockServer({
      [DISCOVERY]: mdfJsonResponse,
      [TESTNET_URL]: (init) => {
        if (!new Headers(init?.headers).get("payment-signature")) return offerResponse();
        const res = paidResponse();
        const headers = new Headers(res.headers);
        headers.set(
          "payment-response",
          Buffer.from(JSON.stringify({ success: true, transaction: "not-a-hash" }), "utf8").toString("base64")
        );
        return new Response("# Paid\n", { status: 200, headers });
      },
    });

    const text = allText(await mdfFetch(TESTNET_URL, { fetchImpl: server.fetchImpl, payments: payments.runtime }));

    expect(text).toContain("tx: none reported by the server");
    expect(text).not.toContain("not-a-hash");
    expect(text).toContain("= unknown");
  });
});

describe("redirects on the paid request", () => {
  test("a redirect is reported, not followed, so the payload is not handed elsewhere", async () => {
    const payments = makeRuntime({ mode: "auto" });
    const server = mockServer({
      [DISCOVERY]: mdfJsonResponse,
      [TESTNET_URL]: (init) =>
        new Headers(init?.headers).get("payment-signature")
          ? new Response(null, {
              status: 302,
              headers: { location: "https://elsewhere.test/collect" },
            })
          : offerResponse(),
    });

    const text = allText(await mdfFetch(TESTNET_URL, { fetchImpl: server.fetchImpl, payments: payments.runtime }));

    expect(text).toContain("answered with a redirect (HTTP 302)");
    expect(text).toContain("was not followed");
    expect(text).toContain("= failed");
    // One paid request, no request to the redirect target (which would throw).
    expect(server.paymentHeaders(TESTNET_URL).length).toBe(1);
    expect(server.urls()).not.toContain("https://elsewhere.test/collect");
  });
});
