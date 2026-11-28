# Vendored sources

Files in this directory are copied verbatim from an upstream repository and are
never fetched at runtime. Each entry records where it came from, the revision,
and the sha256 of the vendored copy, so a refresh can be checked rather than
trusted.

## `mdf-402.schema.json`

| | |
|---|---|
| Upstream | `bitcryptic-gw/mdf` — `mdf-402.schema.json` |
| Tag | **v0.3.1** |
| Commit | `31cd49c3e39b6c902fe5b5061c6ba3d89b5f8ea9` (tag date 2026-11-11) |
| sha256 | `b3b9f1ef5a5e62afa8b2fdbdbe30a2e25517e8fa2c2718ef1ad1f9f2edf19b5b` |

Validates the JSON body of a `402 Payment Required` — the x402 v2
`PaymentRequired` object, with MDF's own fields under `extensions.mdf` — and so
also the same object carried base64 in the `PAYMENT-REQUIRED` header.

**Sync note.** To refresh: `git -C <mdf clone> show v<tag>:mdf-402.schema.json`,
compare the sha256 above with the new file, re-run `bun test` (the hostile-input
suite asserts that schema-invalid offers are rejected), and update the tag, the
commit and the sha256 here in the same commit. A schema that no longer matches
this note is a defect, not a detail.
