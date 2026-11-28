import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { FetchLike } from "../src/mdf-fetch.ts";

const FIXTURES = join(import.meta.dir, "fixtures", "demo");

export type FixtureName =
  | "free-page"
  | "premium"
  | "micropayment"
  | "showcase"
  | "testnet"
  | "private-token"
  | "not-found"
  | "mdf-json";

type Meta = {
  status: number;
  statusText: string;
  headers: Record<string, string>;
};

export function fixtureMeta(name: FixtureName): Meta {
  return JSON.parse(readFileSync(join(FIXTURES, `${name}.meta.json`), "utf8")) as Meta;
}

export function fixtureBody(name: FixtureName): string {
  return readFileSync(join(FIXTURES, `${name}.body`), "utf8");
}

export function fixtureResponse(name: FixtureName): Response {
  const meta = fixtureMeta(name);
  return new Response(readFileSync(join(FIXTURES, `${name}.body`)), {
    status: meta.status,
    statusText: meta.statusText,
    headers: meta.headers,
  });
}

export type Call = { url: string; init: RequestInit | undefined };

/**
 * A fetch that answers from a routing table and records every call. Routing is
 * exact-match on the URL, so a request to a URL that was never registered — an
 * offer's resource, facilitator or auth endpoint — throws and fails the test.
 */
export function routedFetch(routes: Record<string, () => Response>): {
  calls: Call[];
  fetchImpl: FetchLike;
  urls: () => string[];
} {
  const calls: Call[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, init });
    const route = routes[url];
    if (!route) throw new Error(`unexpected request to ${url}`);
    return route();
  };
  return { calls, fetchImpl, urls: () => calls.map((c) => c.url) };
}

export function jsonResponse(
  value: unknown,
  init: { status?: number; headers?: Record<string, string> } = {}
): Response {
  return new Response(JSON.stringify(value), {
    status: init.status ?? 402,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
}

export function mdfJson(version: string | undefined): () => Response {
  const doc: Record<string, unknown> = { site: "https://example.test" };
  if (version !== undefined) doc.mdf_version = version;
  return () => jsonResponse(doc, { status: 200 });
}

export function allText(result: { content: Array<{ text: string }> }): string {
  return result.content.map((c) => c.text).join("\n");
}
