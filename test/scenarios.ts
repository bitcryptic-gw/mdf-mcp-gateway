/**
 * A fixed scenario set for the "payments disabled" regression.
 *
 * These are the inputs the 0.2.0 build was captured against (see
 * `test/fixtures/baseline-0.2.0.json`, generated from commit `988a46a`). The
 * assertion is byte identity: with no config — or `enabled: false` — the tool
 * must return exactly what 0.2.0 returned.
 */

import { mdfFetch } from "../src/mdf-fetch.ts";
import { allText, fixtureBody, fixtureResponse, jsonResponse, mdfJson, routedFetch } from "./helpers.ts";

const DEMO = "https://mdf-demo.bitcryptic.com";

function demo(path: string, fixture: Parameters<typeof fixtureResponse>[0]) {
  const fetch = routedFetch({
    [`${DEMO}/mdf.json`]: () => fixtureResponse("mdf-json"),
    [`${DEMO}${path}`]: () => fixtureResponse(fixture),
  });
  return { fetch, url: `${DEMO}${path}` };
}

export const SCENARIOS: Record<string, () => Promise<string>> = {
  "free-page": async () => {
    const { fetch, url } = demo("/docs/getting-started", "free-page");
    return allText(await mdfFetch(url, { fetchImpl: fetch.fetchImpl }));
  },
  "premium-402": async () => {
    const { fetch, url } = demo("/premium/deep-dive", "premium");
    return allText(await mdfFetch(url, { fetchImpl: fetch.fetchImpl }));
  },
  "testnet-402": async () => {
    const { fetch, url } = demo("/testnet/intro", "testnet");
    return allText(await mdfFetch(url, { fetchImpl: fetch.fetchImpl }));
  },
  "micropayment-402": async () => {
    const { fetch, url } = demo("/micropayment/intro", "micropayment");
    return allText(await mdfFetch(url, { fetchImpl: fetch.fetchImpl }));
  },
  "showcase-402": async () => {
    const { fetch, url } = demo("/showcase/dual-rail", "showcase");
    return allText(await mdfFetch(url, { fetchImpl: fetch.fetchImpl }));
  },
  "token-tier-402": async () => {
    const { fetch, url } = demo("/private/internals", "private-token");
    return allText(await mdfFetch(url, { fetchImpl: fetch.fetchImpl }));
  },
  "unsupported-version-402": async () => {
    const fetch = routedFetch({
      "https://example.test/mdf.json": mdfJson("0.2.0"),
      "https://example.test/priced": () => new Response(fixtureBody("premium"), { status: 402 }),
    });
    return allText(await mdfFetch("https://example.test/priced", { fetchImpl: fetch.fetchImpl }));
  },
  "schema-invalid-402": async () => {
    const fetch = routedFetch({
      "https://example.test/mdf.json": mdfJson("0.3.1"),
      "https://example.test/priced": () =>
        jsonResponse({ x402Version: 2, resource: {}, accepts: [], extensions: {} }),
    });
    return allText(await mdfFetch("https://example.test/priced", { fetchImpl: fetch.fetchImpl }));
  },
  "503-with-retry-after": async () => {
    const fetch = routedFetch({
      "https://example.test/mdf.json": mdfJson("0.3.1"),
      "https://example.test/busy": () =>
        new Response("busy", { status: 503, headers: { "retry-after": "30" } }),
    });
    return allText(await mdfFetch("https://example.test/busy", { fetchImpl: fetch.fetchImpl }));
  },
  "404-page": async () => {
    const { fetch, url } = demo("/nonexistent", "not-found");
    return allText(await mdfFetch(url, { fetchImpl: fetch.fetchImpl }));
  },
  "plain-html-no-mdf": async () => {
    const fetch = routedFetch({
      "https://example.test/mdf.json": () => new Response("nope", { status: 404 }),
      "https://example.test/page": () => new Response("<html>hi</html>", { status: 200 }),
    });
    return allText(await mdfFetch("https://example.test/page", { fetchImpl: fetch.fetchImpl }));
  },
};

export async function runScenarios(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [name, scenario] of Object.entries(SCENARIOS)) out[name] = await scenario();
  return out;
}
