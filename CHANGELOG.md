# Changelog

All notable changes to the MDF MCP Gateway are documented here.

Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Versioning follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [Unreleased]

## [0.3.1] - 2026-11-28

Warn before paying again for a page that was just paid for. At 0.3.0 a client
that lost a tool result after a payment had **settled** could retry the same
call and pay twice; the gateway behaved as designed, because a `settled` entry
did not block a fresh quote. On testnet that cost pennies; on mainnet it would
be real money.

### Added
- **A recent-payment check at quote time**, in both modes. The ledger is asked
  for an attempt whose **latest** status is `settled`, for the same URL and the
  same offer hash, settled inside the new `payments.recent_paid_window_s`.
- **`payments.recent_paid_window_s`**: integer seconds, default `600`, accepted
  range `0`–`86400`, `0` turning the check off. Validated as strictly as the
  other keys — a negative, over-range, fractional or non-numeric value refuses
  to start the process.
- **A warning that opens the quote** when there is a recent match: how long ago
  the page was paid, the amount and network, the transaction hash and the
  attempt, and that paying again buys the same page again.
- **A `confirm`-mode second purchase stays possible**: the `confirm_token` is
  still issued, so paying twice is one confirmation away — a decision made
  knowing about the first payment.
- **`auto` mode never auto-pays a recent duplicate.** That call falls back to
  the confirm flow — warning, quote and `confirm_token` — and signs nothing.
  There is no parameter that skips the check.

### Changed
- A different offer hash for the same URL (a changed price, `payTo` or rail), a
  different URL, a match outside the window and a `failed` attempt get no
  warning: they are not duplicates. An `unknown` attempt still goes through the
  0.3.0 in-flight reuse rule, unchanged.

### Not built
- **No paid-content cache.** The gateway keeps nothing it has paid for, so a
  lost reply means buying the page again deliberately, or going without.
  Replaying paid content is a caching question, not a duplicate-payment one.

### Tests
- 153 tests (24 new): the recent-payment lookup itself (window, latest status,
  offer hash, URL, `failed`/`unknown`, window `0`, unreadable ledger) and the
  flow around it in both modes, including that the warned quote's token still
  pays and that auto mode leaves the ledger byte-for-byte unchanged.

## [0.3.0] - 2026-11-28

Payments, testnet first: x402 v2, the `exact` scheme, USDC. Off unless a config
file turns it on, and byte-identical to 0.2.0 when it is off.

### Added
- **A payments configuration file**, named by `MDF_GATEWAY_CONFIG` (a path, never
  a value). Parsed strictly — unknown keys are errors — and the process refuses
  to start when payments are enabled and the key file, allowlist, network list,
  caps or budget are missing or wrong, when a mainnet network is enabled without
  `allow_mainnet: true`, or when the key file is missing, empty, unreadable, not
  32 bytes of hex, owned by another user, or group- or world-accessible.
- **A `Signer` interface with one implementation, `FileKeySigner`.** The key is
  read from a `0600` file into a closure; nothing else ever sees it. Startup logs
  the derived address only.
- **Quote and confirm.** A priced fetch returns a quote (rail, human and atomic
  amount, `payTo`, remaining budget) and a 128-bit single-use `confirm_token`
  bound to the URL, the rail and the hash of the accepted `accepts[]` entry,
  expiring at the earlier of 120 s and the offer's timeout. Confirming re-fetches
  the offer, re-runs every check, compares rail/`payTo`/asset/amount/network with
  the quote, then signs once and retries with `PAYMENT-SIGNATURE`. A paid 200
  returns the content and a receipt with the `PAYMENT-RESPONSE` transaction.
  `mode: "auto"` skips the token but runs the same fresh fetch and checks.
- **Policy, checked at quote time and again on the fresh offer**: schema, host
  allowlist, `resource` identity, `exact` scheme, enabled network, the known USDC
  contract per network (plus its EIP-712 `name`/`version`), `eip3009` transfer
  method, EIP-55 `payTo`, positive atomic amount, 10–1800 s timeout, per-request
  cap, remaining period budget. A refusal names the check that failed.
- **An append-only JSONL ledger** at a configured path, mode `0600`: terms,
  offer hash, status (`signed`/`settled`/`failed`/`unknown`), tx hash, and the
  signed payload on the `signed` entry. The daily (UTC) budget is computed from
  it, so a restart cannot reset the day.
- **Never signing twice.** A `signed` or `unknown` entry for the same URL and
  offer hash inside the offer's timeout is reused rather than re-signed. After
  sending, a transport error or a 5xx is retried once with the same payload; a
  503 with `Retry-After` is reported without a retry; a 402 after payment is
  never re-signed; a redirect is reported, never followed.
- **Dependencies**: `@x402/evm` and `@x402/core` `2.30.0` (Apache-2.0), the same
  version the reference facilitator verifies with, and `viem` `2.57.16` (MIT).
- `config.example.json` (payments disabled) and 88 new tests covering the happy
  paths, every refusal, token and offer abuse, settlement and retry outcomes,
  key handling, the no-outbound rule on the payment path, and a spawned-process
  check that the key appears in no output, log or ledger.

### Changed
- `mdf_fetch` takes an optional `confirm_token` when payments are enabled; with
  payments off the tool has exactly its 0.2.0 parameter list and description.
- HTTP reading and the 200 summary footer moved to `src/http.ts` and
  `src/render.ts` so the free and paid paths render a 200 identically.
- `src/offer.ts` exposes `loadOffer`, so the payment path validates with the same
  code the renderer uses.
- Version `0.3.0` in `package.json` and in the MCP server info.

### Security
- Key material never reaches output, logs, the ledger, argv or the environment;
  only the derived address is logged.
- Confirm-token comparisons are timing-safe, including the already-used check.
- Nothing named inside an offer is fetched, including on the payment path; the
  paid request is not redirected.
- The honest limits — the key lives in process memory, and `confirm` is a
  decision point rather than a substitute for the caps and the allowlist — are
  written down in the README.
- `.gitleaksignore` carries the one historical false positive: the public anvil
  test key committed in `42db8b0` and removed from the tree in `a751fd1`. A
  history scan is clean because of that entry, not because history was rewritten.

## [0.2.0] - 2026-11-28

Refresh for MDF 0.3.1 (x402 v2). The 402 path was written against the 0.2.0
body shape (`payment.amount`, `payment.currency`, `payment.rail`) and would have
misread every live offer, which is an x402 v2 `PaymentRequired` with MDF's own
fields under `extensions.mdf`. The scope is unchanged: this build surfaces
offers and does not pay.

### Added
- **Offer parsing for MDF 0.3.x.** Discovery reads `mdf_version` from
  `/mdf.json`. A 0.3.x site takes the full path; any other version still
  negotiates, but a 402 is surfaced raw and bounded with a note that offers are
  not parsed for it.
- **Schema validation.** `src/vendor/mdf-402.schema.json`, copied from the spec
  at tag `v0.3.1` (commit `31cd49c`, sha256 `b3b9f1ef…b5b`), with the sync note
  in `src/vendor/SOURCES.md`. An offer that fails validation is reported with
  its errors and no field from it is rendered.
- **`PAYMENT-REQUIRED` header cross-check.** The base64 header is decoded and
  compared with the body; a disagreement is reported and the body is rendered.
- **Per-rail rendering.** Scheme, network, asset and amount for each
  `accepts[]` entry, with human units only where the decimals are certain: USDC
  on `eip155:8453` and `eip155:84532` (6, from the reference server's asset
  table) and `lnbtc` millisatoshis, shown in sats as well. Anything else is
  shown in atomic units with its asset id, and testnet rails are marked.
- **`extensions.mdf.info` fields the spec defines**: `version`,
  `price_summary`, `expires_at`, `source_bytes`, `savings`, `token_estimate`
  with its note, and `auth_endpoint` shown as text and never contacted.
- **503 handling.** `Retry-After` is reported as "temporarily unavailable, retry
  after N s", with no retry.
- **A real test suite** (`bun test`, 41 cases): fixtures captured from the live
  demo, hostile-input cases, and an assertion that no request is made to any URL
  taken from an offer.

### Changed
- The 200 footer takes `source_bytes` from `X-MDF-Source-Bytes`, the header
  0.3.1 defines for responses where a body-level field is not appropriate, and
  records `X-MDF-Version`. Fields that cannot be filled are omitted.
- A non-200 response is reported from the response already in hand instead of
  being requested a second time.
- Dependencies: `@modelcontextprotocol/sdk` `^1.32.2` (installed 1.32.2), `zod`
  `^4.6.7` (installed 4.6.7), `ajv` `^8.20.0` for schema validation. `bun-types`
  is pinned to `1.4.5` instead of `latest`; TypeScript is `^7.0.2` (installed
  7.0.2). Tested on Bun 1.3.14, declared as the engine floor.
- Version `0.2.0` in `package.json` and in the MCP server info.
- The tool description is plain: it no longer claims markdown is smaller.

### Security
- Every string echoed back to the model is stripped of control characters and
  bounded; amounts are formatted with `BigInt` so a 400-digit amount cannot
  round or overflow.
- No network call is ever made to a URL named inside an offer — resource,
  facilitator or auth endpoint.

## [0.1.0] - 2026-09-16

Minimal `mdf_fetch` build: `/mdf.json` probe, `Accept: text/markdown`
negotiation, the free 200 path with a summary footer, an inert 402 that returned
the raw offer unparsed, and a plain-fetch fallback for sites without MDF.
