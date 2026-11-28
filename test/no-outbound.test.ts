import { describe, expect, test } from "bun:test";
import { mdfFetch } from "../src/mdf-fetch.ts";
import { allText, fixtureBody, mdfJson, routedFetch } from "./helpers.ts";

/**
 * The rule: the gateway only ever requests the caller's URL and that origin's
 * /mdf.json. Nothing named inside an offer is fetched — not the resource, not a
 * facilitator, not an auth endpoint. Any extra request throws in routedFetch,
 * so an unexpected URL fails the test rather than passing silently.
 */

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

function hostileOffer(): Record<string, unknown> {
  return {
    x402Version: 2,
    resource: {
      url: "https://elsewhere.test/other-resource",
      mimeType: "text/markdown",
      serviceName: "Elsewhere",
      iconUrl: "https://elsewhere.test/icon.png",
    },
    accepts: [
      {
        scheme: "exact",
        network: "eip155:8453",
        amount: "10000",
        asset: USDC,
        payTo: "0x000000000000000000000000000000000000dEaD",
        maxTimeoutSeconds: 300,
        extra: {
          facilitator: "https://facilitator.test/verify",
          settleUrl: "https://facilitator.test/settle",
        },
      },
    ],
    extensions: {
      mdf: {
        info: {
          version: "0.3.1",
          price_summary: "10000 (0.01 USDC) on eip155:8453",
          auth_endpoint: "https://elsewhere.test/mdf/auth",
        },
        schema: { type: "object" },
      },
      bazaar: { resources: ["https://elsewhere.test/index"] },
    },
  };
}

describe("no outbound call to anything named inside an offer", () => {
  test("only /mdf.json and the requested URL are requested", async () => {
    const fetch = routedFetch({
      "https://example.test/mdf.json": mdfJson("0.3.1"),
      "https://example.test/priced": () =>
        new Response(JSON.stringify(hostileOffer()), { status: 402 }),
    });
    const text = allText(await mdfFetch("https://example.test/priced", { fetchImpl: fetch.fetchImpl }));

    expect(text).toContain("token tier");
    expect(text).toContain("https://elsewhere.test/mdf/auth");
    expect(fetch.urls()).toEqual(["https://example.test/mdf.json", "https://example.test/priced"]);
  });

  test("the same holds when the offer is surfaced raw for an unsupported version", async () => {
    const fetch = routedFetch({
      "https://example.test/mdf.json": mdfJson("0.2.0"),
      "https://example.test/priced": () => new Response(fixtureBody("premium"), { status: 402 }),
    });
    await mdfFetch("https://example.test/priced", { fetchImpl: fetch.fetchImpl });
    expect(fetch.urls()).toEqual(["https://example.test/mdf.json", "https://example.test/priced"]);
  });

  test("the demo fixtures do not cause a fetch of the auth endpoint either", async () => {
    const body = fixtureBody("private-token");
    const fetch = routedFetch({
      "https://example.test/mdf.json": mdfJson("0.3.1"),
      "https://example.test/priced": () => new Response(body, { status: 402 }),
    });
    await mdfFetch("https://example.test/priced", { fetchImpl: fetch.fetchImpl });
    expect(fetch.urls()).toEqual(["https://example.test/mdf.json", "https://example.test/priced"]);
  });

  test("every request goes to the caller's origin and URL only", async () => {
    const fetch = routedFetch({
      "https://example.test/mdf.json": mdfJson("0.3.1"),
      "https://example.test/a": () =>
        new Response(JSON.stringify(hostileOffer()), { status: 402 }),
      "https://example.test/b": () => new Response("# free", {
        status: 200,
        headers: { "content-type": "text/markdown" },
      }),
      "https://example.test/c": () => new Response("<html>plain</html>", { status: 200 }),
    });

    await mdfFetch("https://example.test/a", { fetchImpl: fetch.fetchImpl });
    await mdfFetch("https://example.test/b", { fetchImpl: fetch.fetchImpl });
    await mdfFetch("https://example.test/c", { fetchImpl: fetch.fetchImpl });

    const hosts = new Set(fetch.calls.map((c) => new URL(c.url).host));
    expect([...hosts]).toEqual(["example.test"]);
    expect(fetch.urls().sort()).toEqual([
      "https://example.test/a",
      "https://example.test/b",
      "https://example.test/c",
      "https://example.test/mdf.json",
      "https://example.test/mdf.json",
      "https://example.test/mdf.json",
    ]);
  });
});
