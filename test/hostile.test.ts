import { describe, expect, test } from "bun:test";
import { mdfFetch } from "../src/mdf-fetch.ts";
import { allText, fixtureBody, mdfJson, routedFetch } from "./helpers.ts";

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

function offer(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    x402Version: 2,
    resource: { url: "https://example.test/priced", mimeType: "text/markdown" },
    accepts: [
      {
        scheme: "exact",
        network: "eip155:8453",
        amount: "10000",
        asset: USDC,
        payTo: "0x000000000000000000000000000000000000dEaD",
        maxTimeoutSeconds: 300,
      },
    ],
    extensions: {
      mdf: {
        info: { version: "0.3.1", price_summary: "10000 (0.01 USDC) on eip155:8453" },
        schema: { type: "object" },
      },
    },
    ...overrides,
  };
}

function pricedRoute(body: string | (() => string), headers: Record<string, string> = {}) {
  return {
    "https://example.test/mdf.json": mdfJson("0.3.1"),
    "https://example.test/priced": () =>
      new Response(typeof body === "function" ? body() : body, {
        status: 402,
        headers: { "content-type": "application/json", ...headers },
      }),
  };
}

describe("hostile offers", () => {
  test("an oversize body is capped, not echoed whole", async () => {
    const padding = " ".repeat(700 * 1024);
    const routes = {
      "https://example.test/mdf.json": mdfJson("0.2.0"),
      "https://example.test/priced": () =>
        new Response(fixtureBody("premium") + padding, { status: 402 }),
    };
    const fetch = routedFetch(routes);
    const text = allText(await mdfFetch("https://example.test/priced", { fetchImpl: fetch.fetchImpl }));

    expect(text.length).toBeLessThan(25_000);
    expect(text).toContain("truncated");
  });

  test("a 400-digit amount is schema-valid but is not rendered as a price", async () => {
    const huge = "9".repeat(400);
    const doc = offer();
    (doc.accepts as Array<{ amount: string }>)[0]!.amount = huge;
    const fetch = routedFetch(pricedRoute(JSON.stringify(doc)));
    const text = allText(await mdfFetch("https://example.test/priced", { fetchImpl: fetch.fetchImpl }));

    expect(text).toContain("too large to render as a price");
    expect(text).not.toContain(`0.${"9".repeat(50)}`);
  });

  test("a non-numeric amount fails schema validation and no field is shown", async () => {
    const doc = offer();
    (doc.accepts as Array<{ amount: string }>)[0]!.amount = "12.5";
    const fetch = routedFetch(pricedRoute(JSON.stringify(doc)));
    const text = allText(await mdfFetch("https://example.test/priced", { fetchImpl: fetch.fetchImpl }));

    expect(text).toContain("not a valid MDF 0.3.1 402 body");
    expect(text).toContain("accepts/0/amount");
    expect(text).not.toContain("12.5 USDC");
  });

  test("a missing resource block is rejected before any field is rendered", async () => {
    const doc = offer();
    delete doc.resource;
    const fetch = routedFetch(pricedRoute(JSON.stringify(doc)));
    const text = allText(await mdfFetch("https://example.test/priced", { fetchImpl: fetch.fetchImpl }));

    expect(text).toContain("not a valid MDF 0.3.1 402 body");
    expect(text).toContain("must have required property 'resource'");
    expect(text).not.toContain("price summary");
  });

  test("an unknown network with an unknown asset shows atomic units and claims no decimals", async () => {
    const doc = offer({
      accepts: [
        {
          scheme: "monad-native-exact",
          network: "monad-testnet",
          amount: "12345",
          asset: "native",
          payTo: "0xabc",
          maxTimeoutSeconds: 300,
          extra: { chainId: 10143 },
        },
      ],
    });
    (doc.extensions as { mdf: { info: Record<string, unknown> } }).mdf.info.price_summary =
      "12345 native on monad-testnet";
    const fetch = routedFetch(pricedRoute(JSON.stringify(doc)));
    const text = allText(await mdfFetch("https://example.test/priced", { fetchImpl: fetch.fetchImpl }));

    expect(text).toContain("monad-native-exact on monad-testnet");
    expect(text).toContain("12345 atomic units — decimals unknown for this asset, not converted");
    expect(text).not.toContain("12345 USDC");
  });

  test("a token contract that is not the known USDC on a known network is not converted", async () => {
    const doc = offer();
    (doc.accepts as Array<{ asset: string }>)[0]!.asset =
      "0x1111111111111111111111111111111111111111";
    const fetch = routedFetch(pricedRoute(JSON.stringify(doc)));
    const text = allText(await mdfFetch("https://example.test/priced", { fetchImpl: fetch.fetchImpl }));

    expect(text).toContain("decimals unknown for this asset");
  });

  test("control characters in offer strings are stripped before display", async () => {
    const doc = offer();
    const info = (doc.extensions as { mdf: { info: Record<string, unknown> } }).mdf.info;
    info.price_summary = "10000\u0000 (0.01\u001b[31m USDC)\n\r\tforged line";
    (doc.resource as Record<string, unknown>).serviceName = "Demo\u0007 Site";
    const fetch = routedFetch(pricedRoute(JSON.stringify(doc)));
    const text = allText(await mdfFetch("https://example.test/priced", { fetchImpl: fetch.fetchImpl }));

    expect(text).not.toContain("\u0000");
    expect(text).not.toContain("\u001b");
    expect(text).not.toContain("\u0007");
    expect(text).toContain("10000 (0.01[31m USDC) forged line");
  });

  test("a non-http resource URL is rejected by the schema", async () => {
    const doc = offer({ resource: { url: "file:///etc/passwd" } });
    const fetch = routedFetch(pricedRoute(JSON.stringify(doc)));
    const text = allText(await mdfFetch("https://example.test/priced", { fetchImpl: fetch.fetchImpl }));

    expect(text).toContain("not a valid MDF 0.3.1 402 body");
    expect(text).not.toContain("/etc/passwd");
  });

  test("a non-https auth_endpoint is rejected by the schema", async () => {
    const doc = offer();
    const info = (doc.extensions as { mdf: { info: Record<string, unknown> } }).mdf.info;
    info.auth_endpoint = "http://example.test/auth";
    const fetch = routedFetch(pricedRoute(JSON.stringify(doc)));
    const text = allText(await mdfFetch("https://example.test/priced", { fetchImpl: fetch.fetchImpl }));

    expect(text).toContain("not a valid MDF 0.3.1 402 body");
    expect(text).toContain("auth_endpoint");
  });

  test("more than 32 accepts entries is rejected rather than truncated silently", async () => {
    const entry = {
      scheme: "exact",
      network: "lnbtc:000000000019d6689c085ae165831e93",
      amount: "1000",
      asset: "BTC",
      payTo: `03${"0".repeat(64)}`,
      maxTimeoutSeconds: 300,
      extra: {
        assetTransferMethod: "bolt11",
        paymentFlow: "upfront",
        invoice: "lnbc10n1fake",
        requestHash: "0".repeat(64),
        requestBindingProfile: "http:1",
        requestBindingParams: {},
      },
    };
    const doc = offer({ accepts: Array.from({ length: 33 }, () => ({ ...entry })) });
    const fetch = routedFetch(pricedRoute(JSON.stringify(doc)));
    const text = allText(await mdfFetch("https://example.test/priced", { fetchImpl: fetch.fetchImpl }));

    expect(text).toContain("not a valid MDF 0.3.1 402 body");
  });

  test("an offer that is a JSON array rather than an object is handled", async () => {
    const fetch = routedFetch(pricedRoute("[]"));
    const text = allText(await mdfFetch("https://example.test/priced", { fetchImpl: fetch.fetchImpl }));
    expect(text).toContain("The offer could not be read");
  });

  test("a schema-valid offer with no optional fields renders without inventing them", async () => {
    const doc = offer();
    const fetch = routedFetch(pricedRoute(JSON.stringify(doc)));
    const text = allText(await mdfFetch("https://example.test/priced", { fetchImpl: fetch.fetchImpl }));

    expect(text).toContain("0.01 USDC (10000 atomic units, 6 decimals)");
    expect(text).not.toContain("source_bytes");
    expect(text).not.toContain("expires at");
    expect(text).not.toContain("token tier");
  });

  test("a JSON-stringified number for amount is rejected as non-string", async () => {
    const doc = offer();
    (doc.accepts as Array<Record<string, unknown>>)[0]!.amount = 10000;
    const fetch = routedFetch(pricedRoute(JSON.stringify(doc)));
    const text = allText(await mdfFetch("https://example.test/priced", { fetchImpl: fetch.fetchImpl }));
    expect(text).toContain("not a valid MDF 0.3.1 402 body");
  });

  test("a mismatched x402Version is rejected", async () => {
    const doc = offer({ x402Version: 1 });
    const fetch = routedFetch(pricedRoute(JSON.stringify(doc)));
    const text = allText(await mdfFetch("https://example.test/priced", { fetchImpl: fetch.fetchImpl }));
    expect(text).toContain("not a valid MDF 0.3.1 402 body");
  });

  test("the unparsed path also bounds a huge body", async () => {
    const fetch = routedFetch({
      "https://example.test/mdf.json": mdfJson("0.1.0"),
      "https://example.test/priced": () => new Response("x".repeat(600 * 1024), { status: 402 }),
    });
    const text = allText(await mdfFetch("https://example.test/priced", { fetchImpl: fetch.fetchImpl }));
    expect(text.length).toBeLessThan(25_000);
    expect(text).toContain("declares MDF version 0.1.0");
  });
});
