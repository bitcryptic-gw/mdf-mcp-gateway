# Changelog

All notable changes to the MDF MCP Gateway are documented here.

Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Versioning follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [Unreleased]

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
