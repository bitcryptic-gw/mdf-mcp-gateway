/**
 * The payment state machine.
 *
 * Three entry points, one set of checks:
 *
 *   quote    — a 402 that passes policy becomes a quote plus a one-time token.
 *   confirm  — a token plus a **freshly fetched** offer; policy runs again, the
 *              fresh offer is compared with the quoted one, then one signature.
 *   auto     — no token, the same fresh fetch and the same checks.
 *
 * Nothing in a response body can cause a payment: the only ways into `pay()` are
 * a valid confirm token or `mode: auto` with a policy-passing offer. Auto has
 * one exception: an offer that settled inside `recent_paid_window_s` is not
 * auto-paid at all — it falls back to a quote that opens with a warning, so a
 * second purchase of the same page is always a deliberate one.
 */

import { MAX_OFFER_BYTES, MAX_RESPONSE_BYTES, fetchWithTimeout, readBounded, type FetchLike } from "../http.ts";
import { isPaidOffer, loadOffer, renderOffer, type OfferContext, type OfferDocument } from "../offer.ts";
import { textResult, type ToolTextResult } from "../result.ts";
import { okResult } from "../render.ts";
import { checkOffer, type PolicyOk } from "./policy.ts";
import { TOKEN_TTL_MS, type TokenRecord } from "./tokens.ts";
import {
  railOf,
  refusalParts,
  quoteParts,
  afterPaymentParts,
  paidContentParts,
  recentPaymentParts,
} from "./render.ts";
import type { PaymentRuntime } from "./runtime.ts";
import type { SettledPayment } from "./ledger.ts";
import type { SignedPayment } from "./types.ts";

export type { PaymentRuntime };

type Body = { text: string; bytes: number; truncated: boolean };

type FreshRequest =
  | { kind: "offer"; bodyText: string; ctx: OfferContext }
  | { kind: "result"; result: ToolTextResult };

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function partsOf(result: ToolTextResult): string[] {
  return result.content.map((part) => part.text);
}

function tokensSuffix(truncated: boolean): string {
  return truncated ? "\n\n[response truncated at the client's byte cap]" : "";
}

/** Read the offer again, from the origin the caller asked for. */
async function requestOffer(
  url: string,
  fetchImpl: FetchLike,
  mdfVersion: string | undefined
): Promise<FreshRequest> {
  const ctx: OfferContext = {
    requestedUrl: url,
    mdfVersion,
    paymentRequiredHeader: null,
    xMdfVersion: null,
  };

  let res: Response;
  try {
    res = await fetchWithTimeout(fetchImpl, url, { Accept: "text/markdown" });
  } catch (err) {
    return {
      kind: "result",
      result: textResult(`mdf_fetch: request to ${url} failed: ${errorMessage(err)}`),
    };
  }

  ctx.paymentRequiredHeader = res.headers.get("payment-required");
  ctx.xMdfVersion = res.headers.get("x-mdf-version");

  if (res.status === 402) {
    let body: Body;
    try {
      body = await readBounded(res, MAX_OFFER_BYTES);
    } catch (err) {
      return {
        kind: "result",
        result: textResult(
          `mdf_fetch: payment required (HTTP 402), but the offer could not be read: ${errorMessage(err)}`
        ),
      };
    }
    return { kind: "offer", bodyText: body.text, ctx };
  }

  let body: Body;
  try {
    body = await readBounded(res, MAX_RESPONSE_BYTES);
  } catch (err) {
    return {
      kind: "result",
      result: textResult(`mdf_fetch: failed to read response from ${url}: ${errorMessage(err)}`),
    };
  }

  if (res.status === 503) {
    const retry = res.headers.get("retry-after");
    return {
      kind: "result",
      result: textResult(
        `mdf_fetch: ${url} is temporarily unavailable (HTTP 503), ` +
          (retry ? `retry after ${retry}` : "no Retry-After was given") +
          ". Nothing was paid."
      ),
    };
  }

  if (res.status === 200) {
    const parts = okResult(res, body).content.map((part) => part.text);
    const last = parts.pop() ?? "";
    return {
      kind: "result",
      result: textResult(
        ...parts,
        `${last}\nnote: this page no longer requires payment; nothing was paid.` +
          tokensSuffix(body.truncated)
      ),
    };
  }

  return {
    kind: "result",
    result: textResult(
      `HTTP ${res.status} ${res.statusText}\n\n` + body.text + tokensSuffix(body.truncated)
    ),
  };
}

/** `expires_at` from the offer, when it is a parseable timestamp. */
function offerExpiryMs(offer: OfferDocument): number | undefined {
  const value = offer.extensions?.mdf?.info?.expires_at;
  if (typeof value !== "string") return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

function quoteExpiry(runtime: PaymentRuntime, policy: PolicyOk, offer: OfferDocument): number {
  const now = runtime.now();
  let expiresAt = now + TOKEN_TTL_MS;
  expiresAt = Math.min(expiresAt, now + policy.requirement.maxTimeoutSeconds * 1000);
  const offerExpiry = offerExpiryMs(offer);
  if (offerExpiry !== undefined) expiresAt = Math.min(expiresAt, offerExpiry);
  return expiresAt;
}

/**
 * The recent-payment lookup: did this exact offer, at this URL, settle inside
 * the configured window?
 *
 * A ledger that cannot be read is a refusal, not "no recent payment" — the same
 * rule the budget follows.
 */
type RecentLookup =
  | { kind: "none" }
  | { kind: "found"; payment: SettledPayment }
  | { kind: "refusal"; parts: string[] };

function recentFor(url: string, policy: PolicyOk, runtime: PaymentRuntime): RecentLookup {
  let payment: SettledPayment | undefined;
  try {
    payment = runtime.ledger.findRecentSettled(
      url,
      policy.offerHash,
      runtime.config.recentPaidWindowS
    );
  } catch (err) {
    return {
      kind: "refusal",
      parts: refusalParts(
        url,
        "ledger",
        `the recent-payment check cannot read the ledger: ${errorMessage(err)}`
      ),
    };
  }
  return payment ? { kind: "found", payment } : { kind: "none" };
}

type QuoteResult = {
  parts: string[];
  /** Set when the quote opens with a "already paid for" warning. */
  recent?: SettledPayment;
};

function quote(
  url: string,
  ctx: OfferContext,
  offer: OfferDocument,
  runtime: PaymentRuntime,
  note?: string
): QuoteResult {
  // Policy runs on the offer in hand. For a quote, "in hand" is the response
  // the caller just received.
  let used: bigint;
  try {
    used = runtime.ledger.used();
  } catch (err) {
    return {
      parts: refusalParts(
        url,
        "ledger",
        `the budget cannot be computed from the ledger: ${errorMessage(err)}`
      ),
    };
  }

  const policy = checkOffer({ url, offer, config: runtime.config, usedBudget: used });
  if (!policy.ok) return { parts: refusalParts(url, policy.check, policy.reason) };

  const expiresAt = quoteExpiry(runtime, policy, offer);
  const ttlSeconds = Math.ceil((expiresAt - runtime.now()) / 1000);
  if (ttlSeconds <= 0) {
    return {
      parts: refusalParts(
        url,
        "expiry",
        "the offer's expiry has already passed, so it cannot be paid"
      ),
    };
  }

  // A page paid for moments ago still gets a quote and a token — the warning
  // just opens it, so a second purchase is a decision rather than a surprise.
  const recent = recentFor(url, policy, runtime);
  if (recent.kind === "refusal") return { parts: recent.parts };

  const token = runtime.tokens.issue(
    {
      url,
      rail: railOf(policy),
      offerHash: policy.offerHash,
      quoted: {
        network: policy.requirement.network,
        asset: policy.requirement.asset,
        amount: policy.requirement.amount,
        payTo: policy.requirement.payTo,
      },
    },
    expiresAt
  );

  const warning =
    recent.kind === "found"
      ? recentPaymentParts({ url, payment: recent.payment, nowMs: runtime.now() })
      : [];

  return {
    parts: [
      ...warning,
      ...quoteParts({
        ctx,
        policy,
        config: runtime.config,
        used,
        token,
        ttlSeconds,
        ...(note ? { note } : {}),
      }),
    ],
    ...(recent.kind === "found" ? { recent: recent.payment } : {}),
  };
}

/** What changed between the quoted entry and the freshly fetched one. */
function quotedChanges(record: TokenRecord, policy: PolicyOk): string[] {
  const changes: string[] = [];
  const rail = railOf(policy);
  if (rail !== record.rail) changes.push(`rail ${record.rail} → ${rail}`);
  if (policy.requirement.network !== record.quoted.network) {
    changes.push(`network ${record.quoted.network} → ${policy.requirement.network}`);
  }
  if (policy.requirement.asset.toLowerCase() !== record.quoted.asset.toLowerCase()) {
    changes.push(`asset ${record.quoted.asset} → ${policy.requirement.asset}`);
  }
  if (policy.requirement.amount !== record.quoted.amount) {
    changes.push(`amount ${record.quoted.amount} → ${policy.requirement.amount} atomic units`);
  }
  if (policy.requirement.payTo !== record.quoted.payTo) {
    changes.push(`payTo ${record.quoted.payTo} → ${policy.requirement.payTo}`);
  }
  return changes;
}

type SendResult =
  | { kind: "response"; res: Response; body: Body; retried: boolean }
  | { kind: "network"; error: string; retried: boolean };

/**
 * Send the paid request. One retry, with the *same* payload, on a transport
 * error or a 5xx — except a 503 carrying `Retry-After`, which is reported and
 * left alone.
 */
async function sendPaid(url: string, signature: string, fetchImpl: FetchLike): Promise<SendResult> {
  let lastError = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const retried = attempt > 0;
    let res: Response;
    try {
      res = await fetchWithTimeout(
        fetchImpl,
        url,
        {
          Accept: "text/markdown",
          "PAYMENT-SIGNATURE": signature,
        },
        // A redirect would hand the signed authorization to another URL. The
        // payload is single-use and bound to this payee, but it is not ours to
        // move: a 3xx is reported instead of followed.
        { redirect: "manual" }
      );
    } catch (err) {
      lastError = errorMessage(err);
      continue;
    }

    const noRetry = res.status === 503 && res.headers.get("retry-after") !== null;
    if (res.status >= 500 && res.status !== 503 && attempt === 0) {
      await res.body?.cancel().catch(() => {});
      continue;
    }
    if (res.status === 503 && !noRetry && attempt === 0) {
      await res.body?.cancel().catch(() => {});
      continue;
    }

    let body: Body;
    try {
      body = await readBounded(
        res,
        res.status === 402 ? MAX_OFFER_BYTES : MAX_RESPONSE_BYTES
      );
    } catch (err) {
      return { kind: "network", error: `response body could not be read: ${errorMessage(err)}`, retried };
    }
    return { kind: "response", res, body, retried };
  }
  return { kind: "network", error: lastError || "no response", retried: true };
}

type Receipt = { success?: boolean; transaction?: string; network?: string };

/** `PAYMENT-RESPONSE`: base64 JSON `{success, transaction, network, payer}`. */
export function decodePaymentResponse(header: string | null): Receipt | undefined {
  if (header === null || header.trim() === "") return undefined;
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(header.trim(), "base64").toString("utf8"));
  } catch {
    return undefined;
  }
  if (json === null || typeof json !== "object" || Array.isArray(json)) return undefined;
  const value = json as Record<string, unknown>;
  const receipt: Receipt = {};
  if (typeof value.success === "boolean") receipt.success = value.success;
  if (typeof value.transaction === "string" && /^0x[0-9a-fA-F]{64}$/.test(value.transaction)) {
    receipt.transaction = value.transaction;
  }
  if (typeof value.network === "string") receipt.network = value.network;
  return receipt;
}

/**
 * Sign (or reuse a signature already in the ledger) and send.
 *
 * The `signed` ledger entry is written *before* the request goes out, so a crash
 * leaves an in-flight record rather than a payment nobody can account for.
 */
async function payAndFetch(args: {
  url: string;
  fetchImpl: FetchLike;
  runtime: PaymentRuntime;
  policy: PolicyOk;
}): Promise<string[]> {
  const { url, fetchImpl, runtime, policy } = args;
  const { ledger } = runtime;

  const terms = {
    url,
    host: hostOf(url),
    network: policy.requirement.network,
    asset: policy.requirement.asset,
    amount: policy.requirement.amount,
    payTo: policy.requirement.payTo,
    offerHash: policy.offerHash,
  };

  let attempt: string;
  let payload: SignedPayment;
  const reusable = ledger.findReusable(url, policy.offerHash, policy.requirement.maxTimeoutSeconds);
  if (reusable) {
    attempt = reusable.attempt;
    payload = reusable.payload;
  } else {
    try {
      const signed = await runtime.signer.signExactPayment(policy.requirement);
      payload = { ...signed, resource: policy.resource };
    } catch (err) {
      return refusalParts(url, "signing", `the signer refused: ${errorMessage(err)}`);
    }
    try {
      attempt = ledger.appendSigned({ ...terms, payload }).attempt;
    } catch (err) {
      // Nothing has been sent, so nothing can have been paid.
      return refusalParts(
        url,
        "ledger",
        `the signed payment could not be recorded, so it was not sent: ${errorMessage(err)}`
      );
    }
  }

  const signature = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
  const sent = await sendPaid(url, signature, fetchImpl);

  const record = (
    status: "settled" | "failed" | "unknown",
    extra: { txHash?: string; detail?: string } = {}
  ): string | undefined => {
    try {
      ledger.appendOutcome(attempt, status, terms, extra);
      return undefined;
    } catch (err) {
      return `the ledger entry for attempt ${attempt} could not be updated: ${errorMessage(err)}`;
    }
  };

  if (sent.kind === "network") {
    const note = record("unknown", { detail: sent.error });
    const parts = afterPaymentParts({
      url,
      attempt,
      status: "unknown",
      headline: "the paid request failed before any answer came back",
      detail: sent.error,
      retried: sent.retried,
      offerHash: policy.offerHash,
    });
    if (note) parts.push(`note: ${note}`);
    return parts;
  }

  const { res, body } = sent;

  if (res.status === 200) {
    const receipt = decodePaymentResponse(res.headers.get("payment-response"));
    const settled = receipt?.success === true && receipt.transaction !== undefined;
    const notes: string[] = [];
    if (!receipt) {
      notes.push(
        "the server sent no readable PAYMENT-RESPONSE header, so settlement is recorded as unknown"
      );
    } else if (receipt.success !== true) {
      notes.push("the server did not report success in PAYMENT-RESPONSE");
    }
    const status = settled ? "settled" : "unknown";
    const note = record(status, {
      ...(receipt?.transaction ? { txHash: receipt.transaction } : {}),
      ...(settled ? {} : { detail: "no settled PAYMENT-RESPONSE" }),
    });
    if (note) notes.push(note);
    return paidContentParts({
      res,
      body,
      receipt,
      policy,
      attempt,
      status,
      notes,
    });
  }

  if (res.status === 402) {
    const note = record("failed", { detail: "HTTP 402 after payment" });
    const parts = afterPaymentParts({
      url,
      attempt,
      status: "failed",
      headline: "the server answered 402 even with the payment attached",
      detail: "a 402 after payment is never re-signed or retried a second time",
      retried: sent.retried,
      offerHash: policy.offerHash,
    });
    if (note) parts.push(`note: ${note}`);
    return parts;
  }

  if (res.status === 503) {
    const retry = res.headers.get("retry-after");
    const note = record("unknown", { detail: "HTTP 503 after payment" });
    const parts = afterPaymentParts({
      url,
      attempt,
      status: "unknown",
      headline: `the paid request was answered 503${retry ? ` (retry after ${retry})` : ""}`,
      detail:
        res.headers.get("retry-after") !== null
          ? "a 503 with Retry-After is reported, not retried"
          : undefined,
      retried: sent.retried,
      offerHash: policy.offerHash,
    });
    if (note) parts.push(`note: ${note}`);
    return parts;
  }

  if (res.status >= 300 && res.status < 400) {
    const note = record("failed", { detail: `HTTP ${res.status} redirect after payment` });
    const parts = afterPaymentParts({
      url,
      attempt,
      status: "failed",
      headline: `the paid request was answered with a redirect (HTTP ${res.status})`,
      detail:
        "a redirect would hand the signed payment to another URL, so it was not followed",
      retried: sent.retried,
      offerHash: policy.offerHash,
    });
    if (note) parts.push(`note: ${note}`);
    return parts;
  }

  const note = record("failed", { detail: `HTTP ${res.status} after payment` });
  const parts = afterPaymentParts({
    url,
    attempt,
    status: "failed",
    headline: `the paid request was answered HTTP ${res.status}`,
    detail: body.text.trim() === "" ? undefined : body.text.slice(0, 400),
    retried: sent.retried,
    offerHash: policy.offerHash,
  });
  if (note) parts.push(`note: ${note}`);
  return parts;
}

/** The fresh-fetch + policy + pay sequence shared by confirm and auto. */
async function freshAndPay(
  url: string,
  fetchImpl: FetchLike,
  runtime: PaymentRuntime,
  mdfVersion: string | undefined,
  record?: TokenRecord
): Promise<string[]> {
  const fresh = await requestOffer(url, fetchImpl, mdfVersion);
  if (fresh.kind === "result") return partsOf(fresh.result);

  const loaded = loadOffer(fresh.bodyText, fresh.ctx.paymentRequiredHeader);
  if (!loaded.ok) {
    if (loaded.kind === "schema") {
      return refusalParts(
        url,
        "schema",
        `the fresh offer is not a valid MDF 0.3.1 402 body:\n${loaded.errors}`
      );
    }
    return partsOf(renderOffer(fresh.bodyText, false, fresh.ctx));
  }

  let used: bigint;
  try {
    used = runtime.ledger.used();
  } catch (err) {
    return refusalParts(
      url,
      "ledger",
      `the budget cannot be computed from the ledger: ${errorMessage(err)}`
    );
  }

  const policy = checkOffer({
    url,
    offer: loaded.offer,
    config: runtime.config,
    usedBudget: used,
  });
  if (!policy.ok) {
    return refusalParts(url, policy.check, policy.reason);
  }

  if (record) {
    const changes = quotedChanges(record, policy);
    if (changes.length > 0) return reQuote(url, fresh.ctx, loaded.offer, runtime, changes);
  }

  return payAndFetch({ url, fetchImpl, runtime, policy });
}

/**
 * A quote changed between the two calls: refuse, then show the fresh quote so
 * the caller has something to confirm. The used token is not reissued.
 */
function reQuote(
  url: string,
  ctx: OfferContext,
  offer: OfferDocument,
  runtime: PaymentRuntime,
  changes: string[]
): string[] {
  const refusal = refusalParts(
    url,
    "offer_changed",
    `the offer changed between the quote and this call: ${changes.join("; ")}`,
    "Nothing was signed and no payment was sent. A fresh quote follows."
  );
  return [...refusal, ...quote(url, ctx, offer, runtime, "re-quoted after the offer changed").parts];
}

/**
 * Auto mode never auto-pays a page it settled moments ago: a recent match falls
 * back to the confirm flow (warning, quote, token, nothing signed).
 *
 * The checks are run once here just to answer that question. A policy failure is
 * left to `freshAndPay` to report, exactly as it did before, and an unreadable
 * ledger is likewise reported by the path that computes the budget.
 */
function autoRecentGuard(
  url: string,
  ctx: OfferContext,
  offer: OfferDocument,
  runtime: PaymentRuntime
): string[] | undefined {
  let used: bigint;
  try {
    used = runtime.ledger.used();
  } catch {
    return undefined;
  }
  const policy = checkOffer({ url, offer, config: runtime.config, usedBudget: used });
  if (!policy.ok) return undefined;

  const recent = recentFor(url, policy, runtime);
  if (recent.kind === "refusal") return recent.parts;
  if (recent.kind === "none") return undefined;
  return quote(url, ctx, offer, runtime).parts;
}

export async function handlePricedOffer(input: {
  url: string;
  fetchImpl: FetchLike;
  runtime: PaymentRuntime;
  confirmToken?: string;
  first: { bodyText: string; ctx: OfferContext; bodyTruncated: boolean };
}): Promise<ToolTextResult> {
  const { url, fetchImpl, runtime, confirmToken, first } = input;

  const loaded = loadOffer(first.bodyText, first.ctx.paymentRequiredHeader);
  if (!loaded.ok) {
    if (loaded.kind === "schema") {
      return textResult(
        ...refusalParts(
          url,
          "schema",
          `the offer is not a valid MDF 0.3.1 402 body, so it was not read:\n${loaded.errors}`
        )
      );
    }
    return renderOffer(first.bodyText, first.bodyTruncated, first.ctx);
  }

  if (!isPaidOffer(loaded.offer)) {
    return textResult(
      ...refusalParts(
        url,
        "schema",
        "the 402 offers no rail this build can read (no accepts[] entries)"
      )
    );
  }

  const token = confirmToken?.trim();
  if (token !== undefined && token !== "") {
    const consumed = runtime.tokens.consume(token, url);
    if (!consumed.ok) {
      const reason =
        consumed.reason === "expired"
          ? `that confirm token has expired (tokens last ${TOKEN_TTL_MS / 1000} s or until the offer does)`
          : consumed.reason === "used"
            ? "that confirm token has already been used; a token is single-use"
            : "no live quote matches that confirm token";
      return textResult(
        ...refusalParts(
          url,
          "confirm_token",
          `${reason}. Ask for a fresh quote by calling without a token.`
        )
      );
    }
    return textResult(
      ...(await freshAndPay(url, fetchImpl, runtime, first.ctx.mdfVersion, consumed.record))
    );
  }

  if (runtime.config.mode === "auto") {
    const guard = autoRecentGuard(url, first.ctx, loaded.offer, runtime);
    if (guard) return textResult(...guard);
    return textResult(...(await freshAndPay(url, fetchImpl, runtime, first.ctx.mdfVersion)));
  }

  return textResult(...quote(url, first.ctx, loaded.offer, runtime).parts);
}
