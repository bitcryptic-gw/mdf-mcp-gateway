# Security policy

## Reporting a vulnerability

Please report security issues through GitHub's private vulnerability reporting:
open the **Security** tab of this repository and choose **Report a
vulnerability**. That opens a private advisory visible only to the maintainers.

Please do not open a public issue for a vulnerability, and do not include
details in a public pull request.

Include what you can: the version or commit, what the impact is, the steps to
reproduce, and any proof of concept. We will acknowledge the report, work on a
fix, and credit you in the advisory unless you ask us not to.

## Scope and expectations

This is a reference client for the MDF specification. It fetches URLs on behalf
of a model, treats every remote response as untrusted input, and — when a config
file enables payments — can sign and pay per-fetch x402 v2 prices in USDC.

Relevant reports include anything that lets a remote server escape the byte
caps, the schema validation or the control-character sanitisation; anything that
causes a request to a URL taken from an offer, including a facilitator, a
`payTo` address or an `auth_endpoint`; anything that causes a payment outside the
configured caps, budget, network allowlist or host allowlist, or without a valid
confirm token in `confirm` mode; anything that writes key material to output, a
log, the ledger, argv or the environment; and anything that lets one confirm
token be used twice or against another URL.

Payment risk is bounded by design: the key belongs to a dedicated low-balance hot
wallet, the caps and the allowlist are the real limits, and `confirm` mode is a
decision point for the agent and its MCP client rather than a security boundary
against a compromised agent. The README's
"Security model, and its limits" section is the authoritative statement of what
this build does and does not protect against.

The server is expected to be run by the person using it, against URLs that
person chooses. It makes outbound requests to those URLs and to the same
origin's `/mdf.json`; run it only where that is acceptable. With payments
enabled it also holds a signing key in process memory for the life of the
process.
