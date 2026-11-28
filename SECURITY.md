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
of a model, treats every remote response as untrusted input, and does not
implement payment. Relevant reports include anything that lets a remote server
escape the byte caps, the schema validation, or the control-character
sanitisation; anything that causes a request to a URL taken from an offer; or
anything that causes a payment attempt. There is no payment code in this
version, so a payment attempt is a bug by definition.

The server is expected to be run by the person using it, against URLs that
person chooses. It makes outbound requests to those URLs and to the same
origin's `/mdf.json`; run it only where that is acceptable.
