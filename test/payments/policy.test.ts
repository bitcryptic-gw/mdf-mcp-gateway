import { describe, expect, test } from "bun:test";
import { mdfFetch } from "../../src/mdf-fetch.ts";
import { allText } from "../helpers.ts";
import {
  DEMO_PAY_TO,
  OTHER_PAY_TO,
  SEPOLIA_USDC,
  TESTNET_URL,
  fakeClock,
  ledgerEntries,
  makeRuntime,
  mdfJsonResponse,
  mockServer,
  offerBody,
  rawPaymentsConfig,
  seedLedger,
} from "./helpers.ts";
import { validateConfig } from "../../src/config.ts";

const DISCOVERY = "https://mdf-demo.bitcryptic.com/mdf.json";

function setup(overrides: Record<string, unknown> = {}) {
  const clock = fakeClock();
  const test = makeRuntime({ clock, ...(overrides as object) });
  return test;
}

async function refutation(
  body: unknown,
  options: { payments?: ReturnType<typeof setup>; url?: string } = {}
): Promise<{ text: string; headers: string[]; entries: unknown[] }> {
  const payments = options.payments ?? setup();
  const url = options.url ?? TESTNET_URL;
  const server = mockServer({
    [DISCOVERY]: mdfJsonResponse,
    [url]: () =>
      new Response(JSON.stringify(body), {
        status: 402,
        headers: { "content-type": "application/json", "x-mdf-version": "1" },
      }),
  });
  const text = allText(await mdfFetch(url, { fetchImpl: server.fetchImpl, payments: payments.runtime }));
  return {
    text,
    headers: server.paymentHeaders(url),
    entries: ledgerEntries(payments.runtime.ledger.path),
  };
}

describe("policy refusals at quote time", () => {
  test("over the per-request cap", async () => {
    const { text, headers, entries } = await refutation(offerBody({ amount: "20000" }), {
      payments: setup({ cap: "10000" }),
    });
    expect(text).toContain("check: cap");
    expect(text).toContain("above the per-request cap");
    expect(headers).toEqual([]);
    expect(entries).toEqual([]);
  });

  test("over the day's budget", async () => {
    const payments = setup({ cap: "100000", limit: "100000" });
    seedLedger(payments.ledgerPath, [
      {
        v: 1,
        attempt: "seed0001",
        ts: new Date(payments.clock.now()).toISOString(),
        url: TESTNET_URL,
        host: "mdf-demo.bitcryptic.com",
        network: "eip155:84532",
        asset: SEPOLIA_USDC,
        amount: "100000",
        payTo: DEMO_PAY_TO,
        offerHash: "0".repeat(64),
        status: "settled",
      },
    ]);

    const { text, headers, entries } = await refutation(offerBody(), { payments });
    expect(text).toContain("check: budget");
    expect(text).toContain("would exceed the day budget");
    expect(headers).toEqual([]);
    expect(entries.length).toBe(1);
  });

  test("host not on the allowlist", async () => {
    const { text } = await refutation(offerBody(), { payments: setup({ hosts: ["other.test"] }) });
    expect(text).toContain("check: host");
    expect(text).toContain("mdf-demo.bitcryptic.com is not on the payment allowlist");
  });

  test("a network that is not enabled", async () => {
    const { text, headers } = await refutation(
      offerBody({ network: "eip155:8453", resourceUrl: TESTNET_URL }),
      { payments: setup() }
    );
    expect(text).toContain("check: network");
    expect(text).toContain("eip155:8453 is not enabled for payment (enabled: eip155:84532)");
    expect(headers).toEqual([]);
  });

  test("mainnet enabled without allow_mainnet refuses at config load", () => {
    const raw = rawPaymentsConfig({ networks: ["eip155:8453"] });
    const validated = validateConfig(raw);
    expect(validated.ok).toBe(false);
    if (!validated.ok) {
      expect(validated.errors.join(" ")).toContain("allow_mainnet");
    }
  });

  test("mainnet with allow_mainnet is accepted by config validation", () => {
    const raw = rawPaymentsConfig({ networks: ["eip155:8453"], allowMainnet: true });
    const validated = validateConfig(raw);
    expect(validated.ok).toBe(true);
  });

  test("an asset that is not the known USDC contract", async () => {
    const { text } = await refutation(
      offerBody({ asset: "0x4200000000000000000000000000000000000042" })
    );
    expect(text).toContain("check: asset");
    expect(text).toContain("is not the USDC contract this build pays on eip155:84532");
  });

  test("an EIP-712 domain name that disagrees with the table", async () => {
    const { text } = await refutation(offerBody({ name: "USD Coin" }));
    expect(text).toContain("check: asset");
    expect(text).toContain("EIP-712 domain name");
  });

  test("a payTo without a valid EIP-55 checksum", async () => {
    const { text } = await refutation(
      offerBody({ payTo: "0xa7d911138322af8823642bea2b174dfac2725fb7" })
    );
    expect(text).toContain("check: payTo");
    expect(text).toContain("EIP-55");
  });

  test("a resource that is not the requested URL", async () => {
    const { text } = await refutation(offerBody({ resourceUrl: "https://elsewhere.test/other" }));
    expect(text).toContain("check: resource");
    expect(text).toContain("does not match the requested URL");
  });

  test("a scheme other than exact", async () => {
    const { text } = await refutation(offerBody({ scheme: "upto" }));
    expect(text).toContain("check: scheme");
    expect(text).toContain('pays only "exact"');
  });

  test("a maxTimeoutSeconds outside sane bounds", async () => {
    const { text } = await refutation(offerBody({ maxTimeoutSeconds: 5 }));
    expect(text).toContain("check: timeout");
    expect(text).toContain("outside the accepted range");
  });

  test("a transfer method other than eip3009", async () => {
    const { text } = await refutation(offerBody({ transferMethod: "permit2" }));
    expect(text).toContain("check: transfer_method");
    expect(text).toContain("only eip3009 is implemented");
  });

  test("an offer that fails the 402 schema", async () => {
    const invalid = { ...offerBody(), x402Version: 1, accepts: [] };
    const { text, headers } = await refutation(invalid);
    expect(text).toContain("check: schema");
    expect(headers).toEqual([]);
  });

  test("an unreadable payTo on an otherwise valid offer is not echoed as an address", async () => {
    const { text } = await refutation(offerBody({ payTo: OTHER_PAY_TO.toLowerCase() }));
    expect(text).toContain("check: payTo");
    expect(text).not.toContain("payment receipt");
  });

  test("auto mode runs the same checks and signs nothing when they fail", async () => {
    const payments = setup({ mode: "auto", cap: "10000" });
    const server = mockServer({
      [DISCOVERY]: mdfJsonResponse,
      [TESTNET_URL]: () => new Response(JSON.stringify(offerBody({ amount: "20000" })), { status: 402 }),
    });

    const text = allText(
      await mdfFetch(TESTNET_URL, { fetchImpl: server.fetchImpl, payments: payments.runtime })
    );

    expect(text).toContain("check: cap");
    expect(server.paymentHeaders(TESTNET_URL)).toEqual([]);
    expect(ledgerEntries(payments.runtime.ledger.path)).toEqual([]);
    // Auto mode still re-fetches the offer before deciding: discovery, the
    // offer, then the fresh offer.
    expect(server.urls()).toEqual([DISCOVERY, TESTNET_URL, TESTNET_URL]);
  });

  test("auto mode does not pay a mainnet rail when only Sepolia is enabled", async () => {
    const payments = setup({ mode: "auto" });
    const server = mockServer({
      [DISCOVERY]: mdfJsonResponse,
      [TESTNET_URL]: () =>
        new Response(JSON.stringify(offerBody({ network: "eip155:8453" })), { status: 402 }),
    });

    const text = allText(
      await mdfFetch(TESTNET_URL, { fetchImpl: server.fetchImpl, payments: payments.runtime })
    );
    expect(text).toContain("check: network");
    expect(server.paymentHeaders(TESTNET_URL)).toEqual([]);
  });
});
