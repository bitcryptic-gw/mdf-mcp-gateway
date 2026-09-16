import { mdfFetch } from "./mdf-fetch.ts";

const URLS = [
  "https://mdf-demo.bitcryptic.com/docs/getting-started",
  "https://mdf-demo.bitcryptic.com/premium/deep-dive",
  "https://httpbin.org/html",
];

for (const url of URLS) {
  const result = await mdfFetch(url);
  console.log(`\n=== ${url} ===`);
  for (const part of result.content) {
    const preview = part.text.length > 600 ? `${part.text.slice(0, 600)}\n…` : part.text;
    console.log(preview);
  }
}
