import { describe, expect, test } from "bun:test";
import { mdfFetch } from "../../src/mdf-fetch.ts";
import { allText } from "../helpers.ts";
import {
  DEMO,
  TESTNET_URL,
  extractToken,
  fakeClock,
  ledgerEntries,
  makeRuntime,
  mdfJsonResponse,
  mockServer,
  offerResponse,
  paidResponse,
} from "./helpers.ts";

const DISCOVERY = `${DEMO}/mdf.json`;
const OTHER_URL = `${DEMO}/testnet/other`;

function withPaidRoute(clock = fakeClock()) {
  const payments = makeRuntime({ clock });
  const server = mockServer({
    [DISCOVERY]: mdfJsonResponse,
    [TESTNET_URL]: (init) =>
      new Headers(init?.headers).get("payment-signature") ? paidResponse() : offerResponse(),
    [OTHER_URL]: () => offerResponse({ resourceUrl: OTHER_URL }),
  });
  return { payments, server, clock };
}

async function quote(payments: ReturnType<typeof makeRuntime>, server: ReturnType<typeof mockServer>, url = TESTNET_URL) {
  const text = allText(await mdfFetch(url, { fetchImpl: server.fetchImpl, payments: payments.runtime }));
  return { text, token: extractToken(text) };
}

describe("confirm tokens", () => {
  test("a token is refused after it expires, before any fresh request", async () => {
    const { payments, server, clock } = withPaidRoute();
    const { token } = await quote(payments, server);
    const before = server.calls.length;

    clock.advance(121_000);
    const text = allText(
      await mdfFetch(TESTNET_URL, { fetchImpl: server.fetchImpl, payments: payments.runtime, confirmToken: token })
    );

    expect(text).toContain("check: confirm_token");
    expect(text).toContain("has expired");
    // Only discovery and the initial request: no fresh offer, no paid request.
    expect(server.calls.length - before).toBe(2);
    expect(server.paymentHeaders(TESTNET_URL)).toEqual([]);
  });

  test("a token is single-use", async () => {
    const { payments, server } = withPaidRoute();
    const { token } = await quote(payments, server);

    const first = allText(
      await mdfFetch(TESTNET_URL, { fetchImpl: server.fetchImpl, payments: payments.runtime, confirmToken: token })
    );
    expect(first).toContain("payment receipt");

    const second = allText(
      await mdfFetch(TESTNET_URL, { fetchImpl: server.fetchImpl, payments: payments.runtime, confirmToken: token })
    );
    expect(second).toContain("check: confirm_token");
    expect(second).toContain("already been used");
    expect(server.paymentHeaders(TESTNET_URL).length).toBe(1);
    expect(ledgerEntries(payments.runtime.ledger.path).length).toBe(2);
  });

  test("a forged token is refused", async () => {
    const { payments, server } = withPaidRoute();
    await quote(payments, server);

    for (const forged of ["0".repeat(32), "f".repeat(32), "not-a-token", "a".repeat(1024)]) {
      const text = allText(
        await mdfFetch(TESTNET_URL, { fetchImpl: server.fetchImpl, payments: payments.runtime, confirmToken: forged })
      );
      expect(text).toContain("check: confirm_token");
      expect(text).toContain("no live quote matches");
    }
    expect(server.paymentHeaders(TESTNET_URL)).toEqual([]);
  });

  test("a token is bound to its URL", async () => {
    const { payments, server } = withPaidRoute();
    const { token } = await quote(payments, server);

    const text = allText(
      await mdfFetch(OTHER_URL, { fetchImpl: server.fetchImpl, payments: payments.runtime, confirmToken: token })
    );
    expect(text).toContain("check: confirm_token");
    expect(server.paymentHeaders(OTHER_URL)).toEqual([]);
  });

  test("an offer that changes between quote and confirm is refused and re-quoted", async () => {
    const payments = makeRuntime();
    let offers = 0;
    const server = mockServer({
      [DISCOVERY]: mdfJsonResponse,
      [TESTNET_URL]: (init) => {
        if (new Headers(init?.headers).get("payment-signature")) return paidResponse();
        offers += 1;
        // The quote sees 1000; every later fetch sees 2000.
        return offerResponse({ amount: offers === 1 ? "1000" : "2000" });
      },
    });

    const { token } = await quote(payments, server);
    const text = allText(
      await mdfFetch(TESTNET_URL, { fetchImpl: server.fetchImpl, payments: payments.runtime, confirmToken: token })
    );

    expect(text).toContain("check: offer_changed");
    expect(text).toContain("amount 1000 → 2000 atomic units");
    expect(text).toContain("A fresh quote follows");
    expect(text).toContain("quote — exact on eip155:84532 [testnet]");
    expect(text).toContain("amount: 0.002 USDC (2000 atomic units, 6 decimals)");
    const fresh = extractToken(text.split("check: offer_changed")[1]);
    expect(fresh).not.toBe(token);

    expect(server.paymentHeaders(TESTNET_URL)).toEqual([]);
    expect(ledgerEntries(payments.runtime.ledger.path)).toEqual([]);
  });

  test("a changed payTo is refused and re-quoted", async () => {
    const payments = makeRuntime();
    let offers = 0;
    const server = mockServer({
      [DISCOVERY]: mdfJsonResponse,
      [TESTNET_URL]: (init) => {
        if (new Headers(init?.headers).get("payment-signature")) return paidResponse();
        offers += 1;
        return offerResponse({
          payTo: offers === 1 ? "0xa7D911138322aF8823642beA2b174dFaC2725fB7" : "0x000000000000000000000000000000000000dEaD",
        });
      },
    });

    const { token } = await quote(payments, server);
    const text = allText(
      await mdfFetch(TESTNET_URL, { fetchImpl: server.fetchImpl, payments: payments.runtime, confirmToken: token })
    );

    expect(text).toContain("check: offer_changed");
    expect(text).toContain("payTo 0xa7D911138322aF8823642beA2b174dFaC2725fB7 → 0x000000000000000000000000000000000000dEaD");
    expect(server.paymentHeaders(TESTNET_URL)).toEqual([]);
  });

  test("a quote is not issued when the offer has already expired", async () => {
    const clock = fakeClock();
    const payments = makeRuntime({ clock });
    const server = mockServer({
      [DISCOVERY]: mdfJsonResponse,
      [TESTNET_URL]: () => offerResponse({ expiresAt: new Date(clock.now() - 1000).toISOString() }),
    });

    const text = allText(await mdfFetch(TESTNET_URL, { fetchImpl: server.fetchImpl, payments: payments.runtime }));
    expect(text).toContain("check: expiry");
    expect(text).not.toContain("confirm_token");
  });

  test("the quote TTL is the earlier of 120 s and the offer's own expiry", async () => {
    const clock = fakeClock();
    const payments = makeRuntime({ clock });
    const server = mockServer({
      [DISCOVERY]: mdfJsonResponse,
      [TESTNET_URL]: () => offerResponse({ expiresAt: new Date(clock.now() + 30_000).toISOString() }),
    });

    const text = allText(await mdfFetch(TESTNET_URL, { fetchImpl: server.fetchImpl, payments: payments.runtime }));
    expect(text).toContain("quote expires in 30 s");

    clock.advance(31_000);
    const token = extractToken(text);
    const refused = allText(
      await mdfFetch(TESTNET_URL, { fetchImpl: server.fetchImpl, payments: payments.runtime, confirmToken: token })
    );
    expect(refused).toContain("has expired");
  });
});
