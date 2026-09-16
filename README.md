# MDF MCP Gateway

Reference **client** implementation of MDF — an MCP server whose eventual surface
is `mdf_fetch`, `mdf_discover` and `mdf_ledger`, so any MCP-capable agent runtime
can negotiate, evaluate and (in later cuts) pay for MDF content. This build
implements only `mdf_fetch`, the minimal cut per `MCP-GATEWAY.md` §11.

The design doc is [`MCP-GATEWAY.md`](https://github.com/bitcryptic-gw/mdf/blob/main/MCP-GATEWAY.md)
in `bitcryptic-gw/mdf`. This repo is where the code lives; the design doc stays in
`mdf`.

**Status:** minimal `mdf_fetch` build — negotiation and 200-path only, no payment,
no index, no signer.

## Relationship to the tool-selection experiment

`bitcryptic-gw/mdf-selection-experiment` measured whether an agent runtime selects
an MDF-aware fetch tool over its built-in fetch, and whether tool-description
wording changes that (CONCEPT.md open question 10). It answered that question —
tentatively yes, including against a working native fetch — and is retained as a
one-off measurement. This repo is the actual gateway build that follows on from it.

## Scope

This build implements one tool, `mdf_fetch(url)`:

1. Probes `GET {origin}/mdf.json`. If it is absent (non-2xx) or malformed, falls
   through to a plain `GET {url}` and returns the raw body — the tool must stay
   useful on non-MDF sites.
2. Requests the URL with `Accept: text/markdown`.
3. On `200`, returns the markdown plus a small footer: bytes returned,
   `source_bytes`, estimated tokens saved.
4. On `402`, returns the offer untouched (pretty-printed) with a note that
   payment is not implemented — no payment attempt, no retry.
5. On any other status, falls back to the plain fetch behaviour.

### Deliberately not in this build

Per `MCP-GATEWAY.md` §11 ("the smallest possible `mdf_fetch` — negotiation and
200-path only"):

- `mdf_discover` and `mdf_ledger`
- payment logic of any kind — nothing beyond surfacing the 402 offer: no signer,
  wallet, budget, or arbitrage
- the local index / feed (§5) — discovery is a direct `/mdf.json` probe on the
  target's own origin only
- persistent `/mdf.json` caching across calls
- paid/budget footer fields — nothing to report yet

These are the next tasks, not a stalled attempt at the full design.

## Development

```bash
bun install
bun run start      # stdio MCP server
bun run smoke      # exercise free / 402 / non-MDF paths against the live demo
bun run typecheck
```

## License

MIT
