import { describe, expect, test } from "bun:test";
import { mdfFetch } from "../src/mdf-fetch.ts";
import { allText, fixtureBody, fixtureResponse, mdfJson, routedFetch } from "./helpers.ts";

const DEMO = "https://mdf-demo.bitcryptic.com";

function demoRoutes(path: string, fixture: Parameters<typeof fixtureResponse>[0]) {
  return {
    [`${DEMO}/mdf.json`]: () => fixtureResponse("mdf-json"),
    [`${DEMO}${path}`]: () => fixtureResponse(fixture),
  };
}

describe("402 offers from the live demo", () => {
  test("premium: 0.01 USDC on Base mainnet, decimals converted", async () => {
    const fetch = routedFetch(demoRoutes("/premium/deep-dive", "premium"));
    const text = allText(await mdfFetch(`${DEMO}/premium/deep-dive`, { fetchImpl: fetch.fetchImpl }));

    expect(text).toContain("Payment required (HTTP 402)");
    expect(text).toContain("exact on eip155:8453");
    expect(text).toContain("0.01 USDC (10000 atomic units, 6 decimals)");
    expect(text).not.toContain("[testnet]");
    expect(text).toContain("price summary: 10000 (0.01 USDC) on eip155:8453");
    expect(text).toContain("source_bytes: 934");
    expect(text).toContain("spec version: 0.3.1");
    expect(text).toContain("does not implement payment");
    expect(text).not.toContain("disagrees");
  });

  test("micropayment: millisatoshis are shown as sats as well", async () => {
    const fetch = routedFetch(demoRoutes("/micropayment/intro", "micropayment"));
    const text = allText(await mdfFetch(`${DEMO}/micropayment/intro`, { fetchImpl: fetch.fetchImpl }));

    expect(text).toContain("exact on lnbtc:000000000019d6689c085ae165831e93");
    expect(text).toContain("1000 millisatoshis = 1 sat");
    expect(text).toContain("source_bytes: 4128");
  });

  test("showcase: both rails of a multi-rail section are listed", async () => {
    const fetch = routedFetch(demoRoutes("/showcase/dual-rail", "showcase"));
    const text = allText(await mdfFetch(`${DEMO}/showcase/dual-rail`, { fetchImpl: fetch.fetchImpl }));

    expect(text).toContain("accepts[] (2):");
    expect(text).toContain("0.02 USDC (20000 atomic units, 6 decimals)");
    expect(text).toContain("20000 millisatoshis = 20 sat");
  });

  test("testnet: the Sepolia rail is marked as testnet", async () => {
    const fetch = routedFetch(demoRoutes("/testnet/intro", "testnet"));
    const text = allText(await mdfFetch(`${DEMO}/testnet/intro`, { fetchImpl: fetch.fetchImpl }));

    expect(text).toContain("exact on eip155:84532 [testnet]");
    expect(text).toContain("0.001 USDC (1000 atomic units, 6 decimals)");
  });

  test("token tier: the auth endpoint is shown as text and never contacted", async () => {
    const fetch = routedFetch(demoRoutes("/private/internals", "private-token"));
    const text = allText(await mdfFetch(`${DEMO}/private/internals`, { fetchImpl: fetch.fetchImpl }));

    expect(text).toContain("token tier: paying this section issues a credential at");
    expect(text).toContain("https://mdf-demo.bitcryptic.com/mdf/auth");
    expect(text).toContain("shown as text, not contacted");
    expect(fetch.urls()).toEqual([`${DEMO}/mdf.json`, `${DEMO}/private/internals`]);
  });
});

describe("header and body", () => {
  test("a header that disagrees with the body is reported, and the body is rendered", async () => {
    const offer = JSON.parse(fixtureBody("premium")) as {
      accepts: Array<{ amount: string }>;
    };
    offer.accepts[0]!.amount = "99999";
    const header = Buffer.from(JSON.stringify(offer), "utf8").toString("base64");

    const fetch = routedFetch({
      "https://example.test/mdf.json": mdfJson("0.3.1"),
      "https://example.test/priced": () =>
        new Response(fixtureBody("premium"), {
          status: 402,
          headers: { "content-type": "application/json", "payment-required": header },
        }),
    });
    const text = allText(await mdfFetch("https://example.test/priced", { fetchImpl: fetch.fetchImpl }));

    expect(text).toContain("the PAYMENT-REQUIRED header disagrees with the body");
    expect(text).toContain("0.01 USDC (10000 atomic units, 6 decimals)");
    expect(text).not.toContain("99999 atomic units");
  });

  test("a malformed base64 header is reported without hiding a valid body", async () => {
    const fetch = routedFetch({
      "https://example.test/mdf.json": mdfJson("0.3.1"),
      "https://example.test/priced": () =>
        new Response(fixtureBody("premium"), {
          status: 402,
          headers: { "payment-required": "!!! not base64 !!!" },
        }),
    });
    const text = allText(await mdfFetch("https://example.test/priced", { fetchImpl: fetch.fetchImpl }));
    expect(text).toContain("could not be decoded");
    expect(text).toContain("0.01 USDC");
  });

  test("a body that is not JSON falls back to a valid header, with a note", async () => {
    const offer = JSON.parse(fixtureBody("premium")) as unknown;
    const header = Buffer.from(JSON.stringify(offer), "utf8").toString("base64");

    const fetch = routedFetch({
      "https://example.test/mdf.json": mdfJson("0.3.1"),
      "https://example.test/priced": () =>
        new Response("<html>gateway error</html>", {
          status: 402,
          headers: { "payment-required": header },
        }),
    });
    const text = allText(await mdfFetch("https://example.test/priced", { fetchImpl: fetch.fetchImpl }));
    expect(text).toContain("the body could not be read as JSON");
    expect(text).toContain("0.01 USDC");
  });

  test("neither body nor header readable: the raw body is shown, bounded", async () => {
    const fetch = routedFetch({
      "https://example.test/mdf.json": mdfJson("0.3.1"),
      "https://example.test/priced": () => new Response("pay up", { status: 402 }),
    });
    const text = allText(await mdfFetch("https://example.test/priced", { fetchImpl: fetch.fetchImpl }));
    expect(text).toContain("The offer could not be read");
    expect(text).toContain("pay up");
  });
});

describe("MDF versions this build does not parse", () => {
  test("a 0.2.x site still negotiates, but its offer is surfaced raw", async () => {
    const fetch = routedFetch({
      "https://example.test/mdf.json": mdfJson("0.2.0"),
      "https://example.test/priced": () => fixtureResponse("premium"),
    });
    const text = allText(await mdfFetch("https://example.test/priced", { fetchImpl: fetch.fetchImpl }));

    expect(text).toContain("declares MDF version 0.2.0");
    expect(text).toContain("does not parse offers for");
    expect(text).toContain('"x402Version":2');
    expect(text).not.toContain("0.01 USDC (10000");
  });

  test("an /mdf.json with no mdf_version is treated the same way", async () => {
    const fetch = routedFetch({
      "https://example.test/mdf.json": mdfJson(undefined),
      "https://example.test/priced": () => fixtureResponse("premium"),
    });
    const text = allText(await mdfFetch("https://example.test/priced", { fetchImpl: fetch.fetchImpl }));
    expect(text).toContain("MDF version unknown");
  });
});
