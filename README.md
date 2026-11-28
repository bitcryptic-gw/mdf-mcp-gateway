# MDF MCP Gateway

Reference **client** implementation of [MDF (Markdown First)](https://markdownfirst.com):
an MCP server over stdio that gives an agent runtime one tool, `mdf_fetch(url)`.

**Status: 0.3.1 — payments, testnet first.** `mdf_fetch` negotiates for a site's
markdown representation and returns the free path with a short summary footer.
When a page is priced it returns a quote; with a config file enabling payments it
can also pay a quote over x402 v2 in USDC — on Base Sepolia by default, on Base
mainnet only with an explicit opt-in. With no config it pays nothing and behaves
exactly as 0.2.0 did.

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

To enable payments, add `MDF_GATEWAY_CONFIG=/path/to/config.json` to the server's
environment — see [Payments](#payments-031) below. Without it nothing is paid.

## What `mdf_fetch` returns

The tool requests the URL the caller gives it, plus that origin's `/mdf.json` for
discovery. Nothing else is ever fetched.

| What the site does | What comes back |
|---|---|
| Serves no `/mdf.json` | A plain fetch of the URL: status line if not 2xx, then the body, both bounded. |
| `200`, markdown available | The markdown, then a footer: bytes returned, `source_bytes` (`X-MDF-Source-Bytes`) with an estimated token saving, and `X-MDF-Version`. Fields that are not present are omitted. |
| `200`, not markdown | The body as-is — HTML, JSON, whatever the site sent. |
| `402`, site declares MDF 0.3.x | The offer, read from the body and validated against the vendored 0.3.1 schema: resource, MDF price summary, `source_bytes`, expiry, and one line per `accepts[]` entry with scheme, network, asset and amount. Amounts are converted to human units only where the decimals are certain — USDC on Base mainnet and Base Sepolia (6 decimals) and `lnbtc` millisatoshis, shown in sats too. Any other asset is shown in atomic units with its asset id, and testnet rails are marked. A token section's `auth_endpoint` is shown as text, never contacted. |
| `402`, payments enabled | With `mode: "confirm"`, a quote and a `confirm_token` instead — see [Payments](#payments-031). With `mode: "auto"`, the content, having paid within policy. |
| `402`, another MDF version or no readable offer | The raw body, bounded, with a note that the version is not parsed here. |
| `402`, body fails schema validation | The validation errors, and no field from the offer. |
| `503` with `Retry-After` | "Temporarily unavailable, retry after N s". Nothing is retried. |
| Any other status | The status line and the body, from the response already in hand. |

With payments disabled every priced response ends with the same line: this client
does not implement payment, so the offer is surfaced and left alone.

Remote data is treated as hostile input throughout: bodies are read under hard
byte caps, JSON is parsed in a try/catch, the 402 must pass the schema before
any field is used, and every string that reaches the model is stripped of
control characters and bounded.

## Payments (0.3.1)

**Payments are off by default.** With no `MDF_GATEWAY_CONFIG`, or with
`"payments": { "enabled": false }`, there is no signer, no key file, no ledger
and no payment path: the tool returns exactly what 0.2.0 returned, byte for
byte, and a regression test asserts that.

What is implemented: **x402 v2, the `exact` scheme, USDC only**, for sections
priced `access: per_fetch`.

| Network | Enabled | Asset |
|---|---|---|
| Base Sepolia `eip155:84532` | by default | USDC `0x036CbD53842c5426634e7929541eC2318f3dCF7e`, EIP-712 domain `USDC` v`2` |
| Base mainnet `eip155:8453` | only with `payments.allow_mainnet: true` | USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`, EIP-712 domain `USD Coin` v`2` |

Not implemented, and still surfaced as an offer with no way to pay: `lnbtc`
(it needs an NWC pay connection), the token tier (`access: token`), `mdf_discover`
and `mdf_ledger` as tools, and the local index.

### Configuration

`MDF_GATEWAY_CONFIG` holds a **path**, never a value — no key, cap or allowlist
can be set through the environment. Relative paths in the file resolve against
the file's own directory. The file is parsed strictly: an unknown key is an
error, not something ignored.

| Key | Required | Default | Meaning |
|---|---|---|---|
| `payments.enabled` | yes | — | `false` keeps 0.2.0 behaviour exactly. |
| `payments.mode` | no | `"confirm"` | `"confirm"` (quote, then a token) or `"auto"` (pay within policy, no token). |
| `payments.key_file` | when enabled | — | Path to the signer key: 32 bytes of hex, mode `0600` (or stricter), owned by the running user. |
| `payments.ledger_path` | when enabled | — | Append-only JSONL. Created `0600`; an existing file is tightened to `0600`. |
| `payments.hosts` | when enabled | — | Non-empty allowlist of lower-case hostnames, no scheme, port or wildcard. |
| `payments.networks` | no | `["eip155:84532"]` | Enabled CAIP-2 networks. Non-empty when given. |
| `payments.allow_mainnet` | no | `false` | Must be `true` before any mainnet network is accepted. |
| `payments.per_request_cap` | when enabled | — | Largest single payment, in atomic units of USDC (6 decimals). |
| `payments.budget.period` | no | `"day"` | Only `"day"` (UTC) is implemented. |
| `payments.budget.limit` | when enabled | — | Total per period, in atomic units. The cap may not exceed it. |
| `payments.recent_paid_window_s` | no | `600` | Seconds to look back for a payment already made for the same URL and offer. Integer, `0`–`86400`; `0` turns the check off. |

`1 USDC = 1,000,000` atomic units, so `0.001 USDC = 1000`.

```json
{
  "payments": {
    "enabled": true,
    "mode": "confirm",
    "key_file": "/etc/mdf-gateway/signer.key",
    "ledger_path": "/var/lib/mdf-gateway/ledger.jsonl",
    "hosts": ["mdf-demo.bitcryptic.com"],
    "networks": ["eip155:84532"],
    "per_request_cap": "10000",
    "budget": { "period": "day", "limit": "100000" },
    "recent_paid_window_s": 600
  }
}
```

[`config.example.json`](config.example.json) is the same file with payments
disabled.

### Refusing to start

When payments are enabled the process refuses to start — non-zero exit, reason
on stderr — if the key file is missing, empty, unreadable, not a regular file,
owned by another user, group- or world-accessible, or not 32 bytes of hex; if
the host allowlist or the network list is empty; if the cap or the budget is
missing or not a positive integer; if `recent_paid_window_s` is not a whole
number of seconds between `0` and `86400`; if the cap exceeds the budget; if a
mainnet network is enabled without `allow_mainnet: true`; or if the file has an
unknown key or is not valid JSON. At startup it logs the **derived address** and
nothing else about the key.

### How a priced fetch works

Two calls, in `confirm` mode:

1. `mdf_fetch(url)` → the quote: rail, human and atomic amount, `payTo`, the
   remaining budget, and a `confirm_token` (128 random bits, single-use, bound
   to the URL, the rail and the hash of the accepted `accepts[]` entry, expiring
   at the earlier of 120 s and the offer's own timeout).
2. `mdf_fetch(url, confirm_token)` → the offer is **fetched again**, policy is
   re-run on the fresh offer, the fresh rail/`payTo`/asset/amount/network are
   compared with the quote, and only then is one signature made and the request
   retried with `PAYMENT-SIGNATURE`. A 200 returns the content and a receipt:
   amount, network and the transaction hash from `PAYMENT-RESPONSE`.

If the offer changed, the token is refused as used, nothing is signed, and a
fresh quote follows. A used, expired or unknown token is refused the same way.
`mode: "auto"` skips the token but runs the same fresh fetch and the same checks.

The gateway contacts only the URL it was asked for and that origin's
`/mdf.json` — never a facilitator, never a `payTo` address, never an
`auth_endpoint` or an icon. A **redirect on the paid request is not followed**:
the signature would be handed to another URL, so a 3xx is reported instead.

### The checks, at quote time and again after the fresh fetch

Schema valid · host on the allowlist · `resource` equals the requested URL ·
scheme `exact` · network in the enabled list · asset is the known USDC contract
for that network (and, if the offer states an EIP-712 `name`/`version`, that it
matches the table) · `assetTransferMethod` is `eip3009` (or absent) · `payTo` is
a valid EIP-55 address · amount is a positive atomic integer · `maxTimeoutSeconds`
within 10–1800 s · amount within the per-request cap · amount within the
remaining budget. A failure names the check that failed and states that nothing
was signed.

### Ledger, budget and not paying twice

The ledger is append-only JSONL, one `signed` entry (carrying the payload) and
then one outcome entry per attempt, with `settled`, `failed` or `unknown`, the
tx hash when there is one, and the URL, host, network, asset, atomic amount,
`payTo` and offer hash on both. The daily budget comes from it, so a restart
cannot reset the day.

Before signing, an existing `signed` or `unknown` entry for the same URL and
offer hash inside the offer's timeout is **reused** rather than a second
authorization signed. After sending: a transport error or a 5xx is retried once
with the same payload, then recorded as `unknown` and reported; a 503 with
`Retry-After` is reported without a retry; a 402 after payment is never
re-signed. `unknown` counts against the budget, `failed` does not.

A **`settled`** entry does not block a new quote — see the next section for what
it does instead.

### Already paid for: the recent-payment warning

A `settled` entry has to leave a fresh quote possible: paying twice on purpose
must stay available. But a client that loses a tool result and retries the same
call would otherwise pay twice by accident — fine on testnet, real money on
mainnet. So at quote time, in both modes, the gateway looks in the ledger for an
attempt whose **latest** status is `settled`, for the same URL and the same offer
hash, settled inside `payments.recent_paid_window_s` (default `600` s; `0` turns
the check off).

- **`confirm` mode:** the quote opens with a warning saying how long ago the page
  was paid, the amount and network, the transaction hash and the attempt. The
  `confirm_token` is still issued, so a deliberate second purchase is one
  confirmation away — a decision made knowing about the first.
- **`auto` mode:** a recent match is **never auto-paid**. That call returns the
  warning plus a quote and a `confirm_token`, and nothing is signed. No
  parameter skips this.

A different offer hash for the same URL (a changed price, `payTo` or rail), a
different URL, or a match outside the window gets no warning: those are
different purchases. A `failed` attempt settles nothing and does not warn; an
`unknown` one is the in-flight-reuse rule's business, unchanged. A ledger that
cannot be read is a refusal to pay, exactly as it is for the budget.

The gateway keeps **no copy of paid content**, so it cannot replay a page without
buying it again: a lost reply means paying again on purpose, or going without.

### Security model, and its limits

- **The key belongs to a dedicated, low-balance hot wallet.** It is read from a
  checked file into process memory, used behind a `Signer` interface, and never
  logged, echoed, returned in tool output, written to the ledger, or passed
  through argv or env. Nothing outside `src/payments/signer.ts` sees key bytes —
  a separate signer process can replace the file-backed one without touching
  callers.
- **The key stays in memory while the process runs.** A JavaScript string cannot
  be wiped. The bound on the damage is the wallet's balance, the caps and the
  allowlist, not this paragraph.
- **`confirm` is a decision point, not a security boundary.** It gives the agent
  — and the MCP client's per-call approval — a chance to see the price and the
  recipient before money moves, and it makes a page's text unable to spend
  anything on its own. It is not a substitute for the caps and the allowlist: an
  agent that decides to confirm everything is limited only by those.
- **Prompt injection cannot trigger a payment.** Page content is never a
  trigger; only a tool call carrying a valid token can pay in `confirm` mode.
- **Quote tokens do not survive a restart**, by design: a restarted gateway
  voids every outstanding quote.
- **A ledger it cannot read is a refusal to pay**, not a fresh budget: an
  unparseable line outside a torn final line stops the payment path.
- **Testnet only, unless opted in.** Mainnet rails are refused at config load
  without `allow_mainnet: true`; nothing in this build reaches a mainnet chain by
  accident.
- The payments path is not audited. Read `src/payments/` before pointing it at a
  wallet with money in it.

### Creating a testnet wallet (outline)

The wallet is yours to create; this repository never generates, reads or prints
a key. On Base Sepolia the payer needs **no ETH**: the `exact` scheme authorises
an EIP-3009 `transferWithAuthorization`, and the server's facilitator submits it
and pays the gas.

1. Generate a fresh key in a scratch directory with the toolchain you already
   trust — for example a one-liner with this repo's own `viem` dependency — and
   keep it out of shell history.
2. Write it to the path in `payments.key_file` with `umask 077` so the file is
   created `0600`, and confirm with `ls -l` that group and other have no access.
3. Point `MDF_GATEWAY_CONFIG` at a file with `networks: ["eip155:84532"]` and
   that key path, and start the gateway: it logs the address it derived. Check
   that address matches the one you generated.
4. Fund that address with **Base Sepolia USDC only**, from a Base Sepolia faucet.
   No ETH is needed for the payer.
5. Run `mdf_fetch` against a testnet-priced page, confirm the quote, and check
   the receipt's transaction hash on a Sepolia explorer: the USDC `Transfer`
   should be the quoted atomic amount from your address to the offer's `payTo`.



## Tests

```bash
bun test           # 153 cases, no network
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

The payment suite runs entirely against a mocked server and a mocked settle: the
happy paths in both modes, every policy refusal, offer and token abuse, startup
and key-file refusals, the 402/5xx/503/redirect and transport-error outcomes,
payload reuse from an in-flight ledger entry, the recent-payment check in both
modes (a warning and a token, auto falling back without signing, the window,
offer-hash, URL and status distinctions, and a window of `0` switching it off),
`PAYMENT-RESPONSE` decoding, the
no-outbound rule on the payment path, and a byte-identity regression for
payments-disabled output against a snapshot taken from 0.2.0. Keys in tests are
throwaway and live only in the system temp directory. One test spawns the real
server, has it pay a local mock, then greps its stdout, stderr and ledger for
the key.

`bun run smoke` is a walk-through, not an assertion suite: it prints what came
back and pays nothing.

## Deliberately not built

- The `lnbtc` rail. Paying it needs an NWC pay connection; the offer is still
  shown.
- The token tier (`access: token` / `auth_endpoint`): issuing or spending a
  bearer credential is a separate decision from paying per fetch.
- A separate signer process. The `Signer` interface exists so one can be added
  without changing callers; today the key is a file read at startup.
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

With payments enabled it also holds a signing key in process memory and can
spend the wallet's USDC within the configured caps and allowlist. The limits and
their gaps are set out in [Security model, and its limits](#security-model-and-its-limits).

## Links

- Spec: [github.com/bitcryptic-gw/mdf](https://github.com/bitcryptic-gw/mdf)
- Design document: [`MCP-GATEWAY.md`](https://github.com/bitcryptic-gw/mdf/blob/main/MCP-GATEWAY.md)
- Reference server: [github.com/bitcryptic-gw/mdf-reference-server](https://github.com/bitcryptic-gw/mdf-reference-server)
- Project site: [markdownfirst.com](https://markdownfirst.com)
- Live demo: [mdf-demo.bitcryptic.com](https://mdf-demo.bitcryptic.com)

## License

MIT — see [LICENSE](LICENSE).
