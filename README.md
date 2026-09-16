# MDF MCP Gateway

Reference **client** implementation of MDF — an MCP server exposing `mdf_fetch`,
`mdf_discover` and `mdf_ledger`, so any MCP-capable agent runtime can negotiate,
evaluate and (in later cuts) pay for MDF content.

The design doc is [`MCP-GATEWAY.md`](https://github.com/bitcryptic-gw/mdf/blob/main/MCP-GATEWAY.md)
in `bitcryptic-gw/mdf`. This repo is where the code lives; the design doc stays in
`mdf`.

**Status:** scaffold — not yet functional. The build order is `MCP-GATEWAY.md` §11:
the smallest possible `mdf_fetch`, negotiation and 200-path only, no payment, no
index, no signer.

## Relationship to the tool-selection experiment

`bitcryptic-gw/mdf-selection-experiment` measured whether an agent runtime selects
an MDF-aware fetch tool over its built-in fetch, and whether tool-description
wording changes that (CONCEPT.md open question 10). It answered that question —
tentatively yes, including against a working native fetch — and is retained as a
one-off measurement. This repo is the actual gateway build that follows on from it.

## Scope

Initial build (§11): `mdf_fetch(url, max_price?)` — negotiate `Accept: text/markdown`,
return markdown on `200`, fall back to a plain fetch on non-MDF sites. Payment (402),
the local index, and the signer are explicitly out of scope for this cut.

## Development

```bash
bun install
bun run start      # stdio MCP server
bun run typecheck
```

## License

MIT
