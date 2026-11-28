/**
 * Live walk-through. One mdfFetch per URL, two seconds apart, against the
 * public demo and a few real-world sites. It prints what came back; it makes
 * no assertion and pays nothing.
 *
 *   bun run smoke
 */

import { mdfFetch } from "./mdf-fetch.ts";

const DEMO = "https://mdf-demo.bitcryptic.com";

const URLS = [
  `${DEMO}/`,
  `${DEMO}/docs/getting-started`,
  `${DEMO}/premium/deep-dive`,
  `${DEMO}/micropayment/intro`,
  `${DEMO}/showcase/dual-rail`,
  `${DEMO}/testnet/intro`,
  `${DEMO}/private/internals`,
  `${DEMO}/nonexistent-page-xyz`,
  "https://blog.bitcryptic.com/",
  "https://bitcryptic.com/",
  "https://prooflines.org/monad/",
  "https://example.com/",
];

const DELAY_MS = 2000;

function classify(text: string): string {
  if (text.includes("not a valid absolute http(s) URL")) return "invalid-url";
  if (text.includes("temporarily unavailable")) return "503";
  if (text.includes("Payment required (HTTP 402)")) {
    if (text.includes("does not parse offers")) return "402-raw (unsupported version)";
    if (text.includes("not a valid MDF 0.3.1 402 body")) return "402-invalid";
    return "402-offer";
  }
  const status = /^HTTP (\d{3})/.exec(text);
  if (status) return `${status[1]}`;
  if (text.includes("MDF fetch summary")) return "200-markdown";
  if (text.includes("request to") && text.includes("failed")) return "error";
  return "plain";
}

function firstLine(text: string): string {
  const line = text.split("\n").find((l) => l.trim() !== "") ?? "";
  return line.length > 110 ? `${line.slice(0, 110)}…` : line;
}

async function main(): Promise<void> {
  const rows: Array<{ url: string; kind: string; note: string; ms: number }> = [];

  for (const [index, url] of URLS.entries()) {
    if (index > 0) await new Promise((resolve) => setTimeout(resolve, DELAY_MS));
    const started = Date.now();
    const result = await mdfFetch(url);
    const text = result.content.map((c) => c.text).join("\n");
    rows.push({ url, kind: classify(text), note: firstLine(text), ms: Date.now() - started });
  }

  // /mdf.json itself: one direct request, since the tool reads it as discovery.
  await new Promise((resolve) => setTimeout(resolve, DELAY_MS));
  const started = Date.now();
  const res = await fetch(`${DEMO}/mdf.json`, { headers: { Accept: "application/json" } });
  const body = await res.text();
  rows.push({
    url: `${DEMO}/mdf.json`,
    kind: `${res.status}-${res.headers.get("x-mdf-version") === null ? "no-x-mdf-version" : "x-mdf-version"}`,
    note: firstLine(body),
    ms: Date.now() - started,
  });

  const width = Math.max(...rows.map((r) => r.url.length));
  for (const row of rows) {
    console.log(
      `${row.url.padEnd(width)}  ${row.kind.padEnd(30)}  ${String(row.ms).padStart(5)} ms  ${row.note}`
    );
  }
  console.log(`\n${rows.length} URLs, one mdfFetch each, ${DELAY_MS} ms apart.`);
}

await main();
