import { describe, expect, test } from "bun:test";
import { mdfFetch } from "../src/mdf-fetch.ts";
import {
  allText,
  fixtureResponse,
  jsonResponse,
  mdfJson,
  routedFetch,
} from "./helpers.ts";

const DEMO = "https://mdf-demo.bitcryptic.com";

describe("discovery and the plain fallback", () => {
  test("a site without /mdf.json is fetched plainly", async () => {
    const fetch = routedFetch({
      "https://example.test/mdf.json": () => new Response("nope", { status: 404 }),
      "https://example.test/page": () => new Response("<html>hello</html>", { status: 200 }),
    });
    const result = await mdfFetch("https://example.test/page", { fetchImpl: fetch.fetchImpl });
    expect(allText(result)).toContain("<html>hello</html>");
    expect(fetch.urls()).toEqual(["https://example.test/mdf.json", "https://example.test/page"]);
  });

  test("a /mdf.json that is not JSON means a plain fetch", async () => {
    const fetch = routedFetch({
      "https://example.test/mdf.json": () => new Response("{not json", { status: 200 }),
      "https://example.test/page": () => new Response("plain body", { status: 200 }),
    });
    const result = await mdfFetch("https://example.test/page", { fetchImpl: fetch.fetchImpl });
    expect(allText(result)).toContain("plain body");
  });

  test("a failed /mdf.json probe means a plain fetch", async () => {
    const fetch = routedFetch({
      "https://example.test/page": () => new Response("plain body", { status: 200 }),
    });
    const result = await mdfFetch("https://example.test/page", { fetchImpl: fetch.fetchImpl });
    expect(allText(result)).toContain("plain body");
    expect(fetch.urls()).toEqual(["https://example.test/mdf.json", "https://example.test/page"]);
  });

  test("non-http(s) and relative URLs are refused without a request", async () => {
    const fetch = routedFetch({});
    for (const url of ["file:///etc/passwd", "javascript:alert(1)", "/page", ""]) {
      const result = await mdfFetch(url, { fetchImpl: fetch.fetchImpl });
      expect(allText(result)).toContain("not a valid absolute http(s) URL");
    }
    expect(fetch.urls()).toEqual([]);
  });
});

describe("the 200 path", () => {
  test("a free page comes back as markdown with a footer from the response headers", async () => {
    const fetch = routedFetch({
      [`${DEMO}/mdf.json`]: () => fixtureResponse("mdf-json"),
      [`${DEMO}/docs/getting-started`]: () => fixtureResponse("free-page"),
    });
    const result = await mdfFetch(`${DEMO}/docs/getting-started`, { fetchImpl: fetch.fetchImpl });
    const text = allText(result);

    expect(text).toContain("# Getting Started with MDF");
    expect(text).toContain("source_bytes: 1003");
    expect(text).toContain("X-MDF-Version: 1");
    expect(text).toContain("bytes returned: 441");
    expect(text).toContain("estimated tokens saved");
    expect(fetch.urls()).toEqual([`${DEMO}/mdf.json`, `${DEMO}/docs/getting-started`]);
  });

  test("the markdown request carries Accept: text/markdown", async () => {
    const fetch = routedFetch({
      [`${DEMO}/mdf.json`]: () => fixtureResponse("mdf-json"),
      [`${DEMO}/docs/getting-started`]: () => fixtureResponse("free-page"),
    });
    await mdfFetch(`${DEMO}/docs/getting-started`, { fetchImpl: fetch.fetchImpl });
    const init = fetch.calls[1]?.init as RequestInit & { headers?: Record<string, string> };
    expect(init.headers?.Accept).toBe("text/markdown");
  });

  test("footer fields that cannot be filled are omitted", async () => {
    const fetch = routedFetch({
      "https://example.test/mdf.json": mdfJson("0.3.1"),
      "https://example.test/page": () =>
        new Response("# hi", {
          status: 200,
          headers: { "content-type": "text/markdown" },
        }),
    });
    const text = allText(await mdfFetch("https://example.test/page", { fetchImpl: fetch.fetchImpl }));
    expect(text).toContain("bytes returned: 4");
    expect(text).not.toContain("source_bytes");
    expect(text).not.toContain("X-MDF-Version");
  });

  test("a 200 that is not markdown is returned as-is, with no footer", async () => {
    const fetch = routedFetch({
      "https://example.test/mdf.json": mdfJson("0.3.1"),
      "https://example.test/page": () =>
        new Response("<html>page</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
    });
    const text = allText(await mdfFetch("https://example.test/page", { fetchImpl: fetch.fetchImpl }));
    expect(text).toBe("<html>page</html>");
  });

  test("a 404 is reported from the response already in hand — the URL is not requested twice", async () => {
    const fetch = routedFetch({
      [`${DEMO}/mdf.json`]: () => fixtureResponse("mdf-json"),
      [`${DEMO}/nonexistent-page-xyz`]: () => fixtureResponse("not-found"),
    });
    const text = allText(
      await mdfFetch(`${DEMO}/nonexistent-page-xyz`, { fetchImpl: fetch.fetchImpl })
    );
    expect(text).toContain("HTTP 404");
    expect(text).toContain("No content found");
    expect(fetch.urls()).toEqual([`${DEMO}/mdf.json`, `${DEMO}/nonexistent-page-xyz`]);
  });
});

describe("503 with Retry-After", () => {
  test("is surfaced as temporarily unavailable, with no retry", async () => {
    const fetch = routedFetch({
      "https://example.test/mdf.json": mdfJson("0.3.1"),
      "https://example.test/page": () =>
        new Response("", { status: 503, headers: { "retry-after": "30" } }),
    });
    const text = allText(await mdfFetch("https://example.test/page", { fetchImpl: fetch.fetchImpl }));
    expect(text).toContain("temporarily unavailable");
    expect(text).toContain("retry after 30 s");
    expect(text).toContain("Nothing was retried");
    expect(fetch.urls()).toEqual(["https://example.test/mdf.json", "https://example.test/page"]);
  });

  test("a 503 without Retry-After says so rather than inventing one", async () => {
    const fetch = routedFetch({
      "https://example.test/mdf.json": mdfJson("0.3.1"),
      "https://example.test/page": () => new Response("", { status: 503 }),
    });
    const text = allText(await mdfFetch("https://example.test/page", { fetchImpl: fetch.fetchImpl }));
    expect(text).toContain("no Retry-After was given");
  });
});
