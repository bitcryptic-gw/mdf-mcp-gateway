# MDF MCP Gateway

Reference **client** implementation of [MDF (Markdown First)](https://markdownfirst.com):
an MCP server over stdio that gives an agent runtime one tool, `mdf_fetch(url)`.

**Status: 0.2.0 — minimal build.** `mdf_fetch` negotiates for a site's markdown
representation, returns the free path with a short summary footer, and surfaces
the offer when a page is priced. It **does not pay**: there is no signer, no
wallet, no keys and no budget, and it never contacts an address named inside an
offer.

---

## What it is

MDF is an open proposal for serving markdown to agents at the URL they already
fetch, with price as access policy. A site that implements it answers
`Accept: text/markdown` with markdown, advertises itself in `/mdf.json`, and
answers a priced request with a `402` whose body is an x402 v2 `PaymentRequired`
object. The specification is [bitcryptic-gw/mdf](https://github.com/bitcryptic-gw/mdf);
the reference *server* is
[bitcryptic-gw/mdf-reference-server](https://github.com/bitcryptic-gw/mdf-reference-server).

This repository is the reference *client*. The design document for it is
[`MCP-GATEWAY.md`](https://github.com/bitcryptic-gw/mdf/blob/main/MCP-GATEWAY.md);
this repo is where the code lives. The build here is the one §11 describes: the
smallest useful `mdf_fetch`.

## Install and run

```bash
git clone https://github.com/bitcryptic-gw/mdf-mcp-gateway.git
cd mdf-mcp-gateway
bun install
bun run start      # stdio MCP server
```

Any MCP client can start it as a stdio server. Replace `/path/to` with where you
cloned it:

```json
{
  "mcpServers": {
    "mdf": {
      "command": "bun",
      "args": ["run", "/path/to/mdf-mcp-gateway/src/index.ts"]
    }
  }
}
```

Requirements: [Bun](https://bun.sh) 1.3.14 or newer. The tool is registered with a
plain description on purpose — "prefer markdown" wording does not measurably
change tool selection.

## What `mdf_fetch` returns

The tool requests the URL the caller gives it, plus that origin's `/mdf.json` for
discovery. Nothing else is ever fetched.

| What the site does | What comes back |
|---|---|
| Serves no `/mdf.json` | A plain fetch of the URL: status line if not 2xx, then the body, both bounded. |
| `200`, markdown available | The markdown, then a footer: bytes returned, `source_bytes` (`X-MDF-Source-Bytes`) with an estimated token saving, and `X-MDF-Version`. Fields that are not present are omitted. |
| `200`, not markdown | The body as-is — HTML, JSON, whatever the site sent. |
| `402`, site declares MDF 0.3.x | The offer, read from the body and validated against the vendored 0.3.1 schema: resource, MDF price summary, `source_bytes`, expiry, and one line per `accepts[]` entry with scheme, network, asset and amount. Amounts are converted to human units only where the decimals are certain — USDC on Base mainnet and Base Sepolia (6 decimals) and `lnbtc` millisatoshis, shown in sats too. Any other asset is shown in atomic units with its asset id, and testnet rails are marked. A token section's `auth_endpoint` is shown as text, never contacted. |
| `402`, another MDF version or no readable offer | The raw body, bounded, with a note that the version is not parsed here. |
| `402`, body fails schema validation | The validation errors, and no field from the offer. |
| `503` with `Retry-After` | "Temporarily unavailable, retry after N s". Nothing is retried. |
| Any other status | The status line and the body, from the response already in hand. |

Every priced response ends with the same line: this client does not implement
payment, so the offer is surfaced and left alone.

Remote data is treated as hostile input throughout: bodies are read under hard
byte caps, JSON is parsed in a try/catch, the 402 must pass the schema before
any field is used, and every string that reaches the model is stripped of
control characters and bounded.

## Tests

```bash
bun test           # 41 cases, no network
bun run smoke      # live walk-through: one request per URL, 2 s apart
```

The suite runs against fixtures captured from the live demo — a free page,
`/premium/deep-dive`, `/micropayment/intro`, `/showcase/dual-rail`,
`/testnet/intro`, `/private/internals`, a 404 and `/mdf.json` — plus hostile
inputs: an oversize body, a malformed base64 `PAYMENT-REQUIRED` header, a header
that disagrees with the body, a schema-invalid offer, a 400-digit amount, a
non-numeric amount, an unknown network, control characters in strings, a
non-http scheme and a non-https auth endpoint. One file asserts the rule that
nothing named inside an offer is ever requested.

`bun run smoke` is a walk-through, not an assertion suite: it prints what came
back and pays nothing.

## Deliberately not built

- **Payment of any kind** — no signer, wallet, budget or retry. That is the next
  piece of work.
- `mdf_discover` and `mdf_ledger`, the other two tools the design describes.
- The local index and feed: discovery is a direct `/mdf.json` probe on the
  target's own origin.
- Persistent `/mdf.json` caching across calls.

These are tasks, not a stalled attempt at the full design.

## Relationship to the tool-selection experiment

`bitcryptic-gw/mdf-selection-experiment` measured whether an agent runtime
selects an MDF-aware fetch tool over its built-in fetch, and whether
tool-description wording changes that (CONCEPT.md open question 10). It answered
that question — tentatively yes, including against a working native fetch — and
is retained as a one-off measurement. This repo is the gateway build that follows
on from it.

## Security

See [SECURITY.md](SECURITY.md). The server makes outbound requests to the URLs it
is asked to fetch — run it where that is acceptable.

## Links

- Spec: [github.com/bitcryptic-gw/mdf](https://github.com/bitcryptic-gw/mdf)
- Design document: [`MCP-GATEWAY.md`](https://github.com/bitcryptic-gw/mdf/blob/main/MCP-GATEWAY.md)
- Reference server: [github.com/bitcryptic-gw/mdf-reference-server](https://github.com/bitcryptic-gw/mdf-reference-server)
- Project site: [markdownfirst.com](https://markdownfirst.com)
- Live demo: [mdf-demo.bitcryptic.com](https://mdf-demo.bitcryptic.com)

## License

MIT — see [LICENSE](LICENSE).
