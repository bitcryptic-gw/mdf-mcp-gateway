/**
 * Output for the payment path.
 *
 * Same rules as the rest of the client: everything that came off the wire is
 * cleaned and bounded before it is shown, and no string here ever includes key
 * material. These functions return text parts so a caller can append a re-quote
 * to a refusal in one result.
 */

import { cleanText, displayUrl } from "../safe.ts";
import { sourceBytesFromHeader, summaryFooter, truncationSuffix } from "../render.ts";
import type { OfferContext } from "../offer.ts";
import type { PaymentsConfig } from "../config.ts";
import { assetByContract, humanAmount, networkLabel, shortAmount } from "./assets.ts";
import type { PolicyOk } from "./policy.ts";

export type Parts = string[];

function protocolLine(ctx: OfferContext): string {
  const parts: string[] = [];
  if (ctx.xMdfVersion) parts.push(`X-MDF-Version: ${cleanText(ctx.xMdfVersion, 16)}`);
  if (ctx.mdfVersion) parts.push(`mdf_version: ${cleanText(ctx.mdfVersion, 16)}`);
  return parts.length === 0 ? "" : ` — ${parts.join(", ")}`;
}

function offerHead(ctx: OfferContext): string {
  return `Payment required (HTTP 402)${protocolLine(ctx)} — ${displayUrl(ctx.requestedUrl, 300)}`;
}

export function railOf(policy: PolicyOk): string {
  return `${policy.requirement.scheme}:${policy.requirement.network}`;
}

/** A named check failing, and the promise that nothing was sent. */
export function refusalParts(
  url: string,
  check: string,
  reason: string,
  tail = "Nothing was signed and no payment was sent."
): Parts {
  return [
    `mdf_fetch: payment refused — ${displayUrl(url, 300)}`,
    `  check: ${cleanText(check, 64)}\n  reason: ${reason}`,
    tail,
  ];
}

/** "42 seconds ago" / "3 minutes ago" / "1 hour ago". */
function agoText(ageMs: number): string {
  const seconds = Math.max(0, Math.round(ageMs / 1000));
  if (seconds < 1) return "moments ago";
  if (seconds === 1) return "1 second ago";
  if (seconds < 120) return `${seconds} seconds ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 120) return `${minutes} minutes ago`;
  return `${Math.round(minutes / 60)} hours ago`;
}

/**
 * The "you already paid for this" warning that opens a quote.
 *
 * It names what was paid, when and on which transaction, and says plainly that
 * confirming this quote buys the same page a second time. It never blocks: the
 * token is still issued, so the caller can pay twice if that is what it means.
 */
export function recentPaymentParts(args: {
  url: string;
  payment: {
    attempt: string;
    ts: string;
    amount: string;
    network: string;
    asset: string;
    txHash?: string;
  };
  nowMs: number;
}): Parts {
  const { payment } = args;
  const at = Date.parse(payment.ts);
  const when = Number.isFinite(at) ? agoText(args.nowMs - at) : payment.ts;
  const asset = assetByContract(payment.network, payment.asset);
  let amount: string;
  try {
    amount = asset
      ? humanAmount(asset, BigInt(payment.amount))
      : `${payment.amount} atomic units of ${payment.asset}`;
  } catch {
    amount = `${payment.amount} atomic units of ${payment.asset}`;
  }
  const network = asset ? networkLabel(asset) : cleanText(payment.network, 64);

  return [
    `mdf_fetch: this page was already paid for ${when} — ${displayUrl(args.url, 300)}`,
    `  paid at: ${payment.ts}\n  amount: ${amount} on ${network}` +
      `\n  tx: ${payment.txHash ? cleanText(payment.txHash, 80) : "none recorded for that attempt"}` +
      `\n  attempt: ${cleanText(payment.attempt, 64)}`,
    "Paying again buys the same page a second time, and the first payment is not refunded.\n" +
      "The quote below is a separate purchase. A confirm token is still issued, so a second\n" +
      "payment is possible — but only by confirming it knowing about the first.",
  ];
}

export type QuoteInput = {
  ctx: OfferContext;
  policy: PolicyOk;
  config: Extract<PaymentsConfig, { enabled: true }>;
  used: bigint;
  token?: string;
  ttlSeconds: number;
  note?: string;
};

export function quoteParts(input: QuoteInput): Parts {
  const { policy, config, used } = input;
  const asset = policy.asset;
  const remaining = config.budgetLimit > used ? config.budgetLimit - used : 0n;

  const head: string[] = [offerHead(input.ctx)];
  if (input.note) head.push(`note: ${input.note}`);
  head.push(`quote — exact on ${networkLabel(asset)}`);
  head.push(`  amount: ${humanAmount(asset, policy.amount)}`);
  head.push(`  payTo: ${policy.requirement.payTo}`);
  head.push(
    `  per-request cap: ${shortAmount(asset, config.perRequestCap)} ` +
      `(${config.perRequestCapText} atomic units)`
  );
  head.push(
    `  budget: ${shortAmount(asset, used)} of ${shortAmount(asset, config.budgetLimit)} used ` +
      `today (UTC); ${shortAmount(asset, remaining)} remaining`
  );
  head.push(`  offer hash: ${policy.offerHash}`);
  head.push(`  quote expires in ${input.ttlSeconds} s`);

  if (!input.token) {
    // Auto mode never renders a quote; this is defensive.
    return [...head, "Nothing has been paid."];
  }

  return [
    head.join("\n"),
    "Nothing has been paid yet. To approve this charge, call mdf_fetch again with the same\n" +
      "URL and this single-use token (it expires with the quote, and a used token is refused):",
    `  confirm_token: ${input.token}`,
  ];
}

/** A paid 200: the content, the usual summary, then the receipt. */
export function paidContentParts(args: {
  res: Response;
  body: { text: string; bytes: number; truncated: boolean };
  receipt: { success?: boolean; transaction?: string; network?: string } | undefined;
  policy: PolicyOk;
  attempt: string;
  status: "settled" | "unknown";
  notes: string[];
}): Parts {
  const { res, body, receipt, policy, attempt, status } = args;
  const asset = policy.asset;
  const lines: string[] = [];
  for (const note of args.notes) lines.push(`note: ${note}`);
  lines.push(
    `payment receipt: ${shortAmount(asset, policy.amount)} ` +
      `(${policy.requirement.amount} atomic units) on ${networkLabel(asset)}`
  );
  if (receipt?.transaction) lines.push(`tx: ${receipt.transaction}`);
  else lines.push("tx: none reported by the server (PAYMENT-RESPONSE carried no transaction)");
  if (receipt?.network && receipt.network !== policy.requirement.network) {
    lines.push(`note: the server reported settlement on ${cleanText(receipt.network, 64)}`);
  }
  lines.push(`offer hash: ${policy.offerHash}`);
  lines.push(`ledger: attempt ${attempt} = ${status}`);

  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.includes("markdown")) {
    return [body.text + truncationSuffix(body.truncated), lines.join("\n")];
  }
  const summary = summaryFooter(
    body.bytes,
    sourceBytesFromHeader(res.headers.get("x-mdf-source-bytes")),
    res.headers.get("x-mdf-version"),
    body.truncated
  );
  return [body.text, `${summary}\n${lines.join("\n")}`];
}

/**
 * The payment went to the server and the answer was not a 200. Say what
 * happened, name the ledger entry, and do not imply the money is back.
 */
export function afterPaymentParts(args: {
  url: string;
  attempt: string;
  status: "failed" | "unknown";
  headline: string;
  detail?: string;
  retried: boolean;
  offerHash: string;
}): Parts {
  const parts: string[] = [
    `mdf_fetch: ${displayUrl(args.url, 300)} — ${args.headline}`,
    `The signature was not replaced${args.retried ? " (one retry used the same payload)" : ""}.`,
  ];
  if (args.detail) parts.push(`  detail: ${args.detail}`);
  parts.push(`  ledger: attempt ${args.attempt} = ${args.status}`);
  parts.push(`  offer hash: ${args.offerHash}`);
  if (args.status === "unknown") {
    parts.push(
      "The payment may or may not have settled. It is recorded as unknown and it counts " +
        "against the budget; check the ledger and the network before paying again."
    );
  } else {
    parts.push("Nothing was delivered and the payment was not accepted.");
  }
  return parts;
}
