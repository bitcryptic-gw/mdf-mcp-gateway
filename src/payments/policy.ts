/**
 * Payment policy: the checks that stand between an offer on the wire and a
 * signature.
 *
 * Every check runs against the offer as received (schema-validated first) and
 * against the local config — never against what the offer *says* the client's
 * limits are. The chain id, token contract and EIP-712 domain come from the
 * local asset table; the `payTo` must be checksum-correct; the amount must fit
 * the per-request cap and the remaining period budget; the host must be on the
 * allowlist; the resource must be the URL that was asked for.
 *
 * The function is pure: the budget it is given is computed by the caller from
 * the ledger, so the same code runs at quote time and again at confirm time
 * against a freshly fetched offer.
 */

import { createHash } from "node:crypto";
import { getAddress, isAddress } from "viem";
import { canonicalJson, type AcceptEntry, type OfferDocument } from "../offer.ts";
import type { PaymentsConfig } from "../config.ts";
import { assetByContract, type AssetEntry } from "./assets.ts";
import type { ExactRequirement } from "./types.ts";

export type CheckId =
  | "schema"
  | "host"
  | "resource"
  | "scheme"
  | "network"
  | "asset"
  | "transfer_method"
  | "payTo"
  | "amount"
  | "cap"
  | "budget"
  | "timeout";

export type PolicyFailure = { ok: false; check: CheckId; reason: string };

export type PolicyOk = {
  ok: true;
  /** The requirement to sign: local table values, never the offer's. */
  requirement: ExactRequirement;
  /** The offer's own resource object, for the payload. */
  resource: { url: string; mimeType?: string; serviceName?: string; description?: string };
  entry: AcceptEntry;
  asset: AssetEntry;
  amount: bigint;
  /** sha256 of the canonical chosen `accepts[]` entry. */
  offerHash: string;
};

/** An offer's timeout is a bound on how long our authorization stays usable. */
export const MIN_TIMEOUT_SECONDS = 10;
export const MAX_TIMEOUT_SECONDS = 1800;

const ATOMIC = /^(0|[1-9][0-9]*)$/;

/** EIP-55: the address must carry the correct mixed-case checksum. */
export function isEip55Address(value: unknown): value is string {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(value)) return false;
  if (!isAddress(value)) return false;
  try {
    return getAddress(value) === value;
  } catch {
    return false;
  }
}

export function offerHashOf(entry: AcceptEntry): string {
  return createHash("sha256").update(canonicalJson(entry), "utf8").digest("hex");
}

type EnabledPayments = Extract<PaymentsConfig, { enabled: true }>;

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/**
 * The offer-wide checks: host allowlist and resource identity. These do not
 * depend on which rail is chosen, so a failure here refuses the whole offer.
 */
function checkOfferWide(
  url: string,
  offer: OfferDocument,
  config: EnabledPayments
): PolicyFailure | undefined {
  const host = hostOf(url);
  if (host === undefined) {
    return { ok: false, check: "host", reason: "the requested URL has no host" };
  }
  if (!config.hosts.includes(host)) {
    return {
      ok: false,
      check: "host",
      reason: `${host} is not on the payment allowlist (allowed: ${config.hosts.join(", ")})`,
    };
  }

  const resource = offer.resource?.url;
  if (typeof resource !== "string" || resource !== url) {
    return {
      ok: false,
      check: "resource",
      reason:
        "the offer's resource does not match the requested URL " +
        `(offer: ${typeof resource === "string" ? JSON.stringify(resource) : "missing"})`,
    };
  }
  return undefined;
}

/** The offer's resource, bounded to the fields x402 v2 defines. */
function offerResource(offer: OfferDocument): {
  url: string;
  mimeType?: string;
  serviceName?: string;
  description?: string;
} {
  const resource = (offer.resource ?? {}) as Record<string, unknown>;
  return {
    url: typeof resource.url === "string" ? resource.url : "",
    ...(typeof resource.mimeType === "string" ? { mimeType: resource.mimeType } : {}),
    ...(typeof resource.serviceName === "string" ? { serviceName: resource.serviceName } : {}),
    ...(typeof resource.description === "string" ? { description: resource.description } : {}),
  };
}

const CHECK_ORDER: readonly string[] = [
  "scheme",
  "network",
  "asset",
  "transfer_method",
  "payTo",
  "amount",
  "timeout",
  "cap",
  "budget",
];

/** One rail's checks, in a fixed order, so the reported failure is stable. */
function checkEntry(
  entry: AcceptEntry,
  config: EnabledPayments,
  usedBudget: bigint
): Omit<PolicyOk, "resource"> | PolicyFailure {
  if (entry.scheme !== "exact") {
    return {
      ok: false,
      check: "scheme",
      reason: `the rail's scheme is ${JSON.stringify(entry.scheme)}, and this build pays only "exact"`,
    };
  }

  const network = typeof entry.network === "string" ? entry.network : "";
  if (!config.networks.includes(network)) {
    return {
      ok: false,
      check: "network",
      reason:
        `${network === "" ? "the rail has no network" : network} is not enabled for payment ` +
        `(enabled: ${config.networks.join(", ")})`,
    };
  }

  const assetValue = typeof entry.asset === "string" ? entry.asset : "";
  const asset = assetByContract(network, assetValue);
  if (!asset) {
    return {
      ok: false,
      check: "asset",
      reason:
        `${assetValue === "" ? "the rail has no asset" : assetValue} is not the USDC contract ` +
        `this build pays on ${network}`,
    };
  }

  const extra = (entry.extra !== null && typeof entry.extra === "object" ? entry.extra : {}) as Record<
    string,
    unknown
  >;
  const transferMethod = extra.assetTransferMethod;
  if (transferMethod !== undefined && transferMethod !== "eip3009") {
    return {
      ok: false,
      check: "transfer_method",
      reason: `the rail asks for transfer method ${JSON.stringify(transferMethod)}; only eip3009 is implemented`,
    };
  }
  // The domain name and version are part of the signed hash. Accept them only
  // when they agree with the local table; sign with the table's values.
  if (extra.name !== undefined && extra.name !== asset.name) {
    return {
      ok: false,
      check: "asset",
      reason: `the offer's EIP-712 domain name ${JSON.stringify(extra.name)} does not match ${asset.symbol} on ${network} (${JSON.stringify(asset.name)})`,
    };
  }
  if (extra.version !== undefined && extra.version !== asset.version) {
    return {
      ok: false,
      check: "asset",
      reason: `the offer's EIP-712 domain version ${JSON.stringify(extra.version)} does not match ${asset.symbol} on ${network} (version ${asset.version})`,
    };
  }

  if (!isEip55Address(entry.payTo)) {
    return {
      ok: false,
      check: "payTo",
      reason:
        "payTo is not a valid EIP-55 checksummed address " +
        `(got ${JSON.stringify(entry.payTo)})`,
    };
  }

  const amountText = typeof entry.amount === "string" ? entry.amount : "";
  if (!ATOMIC.test(amountText) || amountText === "0") {
    return {
      ok: false,
      check: "amount",
      reason: `the amount ${JSON.stringify(entry.amount)} is not a positive atomic integer string`,
    };
  }
  const amount = BigInt(amountText);

  const timeout = entry.maxTimeoutSeconds;
  if (
    typeof timeout !== "number" ||
    !Number.isInteger(timeout) ||
    timeout < MIN_TIMEOUT_SECONDS ||
    timeout > MAX_TIMEOUT_SECONDS
  ) {
    return {
      ok: false,
      check: "timeout",
      reason:
        `maxTimeoutSeconds ${JSON.stringify(timeout)} is outside the accepted range ` +
        `(${MIN_TIMEOUT_SECONDS}–${MAX_TIMEOUT_SECONDS} s)`,
    };
  }

  if (amount > config.perRequestCap) {
    return {
      ok: false,
      check: "cap",
      reason:
        `the amount ${amountText} atomic units is above the per-request cap ` +
        `${config.perRequestCapText} (${asset.symbol})`,
    };
  }

  if (usedBudget + amount > config.budgetLimit) {
    return {
      ok: false,
      check: "budget",
      reason:
        `paying ${amountText} atomic units would exceed the ${config.budgetPeriod} budget: ` +
        `${usedBudget.toString()} of ${config.budgetLimitText} already committed`,
    };
  }

  return {
    ok: true,
    requirement: {
      scheme: "exact",
      network,
      amount: amountText,
      asset: asset.asset,
      payTo: entry.payTo,
      maxTimeoutSeconds: timeout,
      extra: { assetTransferMethod: "eip3009", name: asset.name, version: asset.version },
    },
    entry,
    asset,
    amount,
    offerHash: offerHashOf(entry),
  };
}

/**
 * Choose a rail that passes every check, or say why none did.
 *
 * `accepts[]` order is the server's preference, so the first passing entry wins.
 * When every entry fails, the failure reported is the one from the entry that
 * cleared the most checks — a rail that is merely unsupported says less than one
 * that was refused for its amount.
 */
export function checkOffer(input: {
  url: string;
  offer: OfferDocument;
  config: EnabledPayments;
  usedBudget: bigint;
}): PolicyOk | PolicyFailure {
  const whole = checkOfferWide(input.url, input.offer, input.config);
  if (whole) return whole;

  const entries = Array.isArray(input.offer.accepts) ? input.offer.accepts : [];
  if (entries.length === 0) {
    return { ok: false, check: "schema", reason: "the offer carries no accepts[] entries" };
  }

  const resource = offerResource(input.offer);
  let best: { failure: PolicyFailure; passed: number; index: number } | undefined;
  for (const [index, entry] of entries.entries()) {
    const checked = checkEntry(entry, input.config, input.usedBudget);
    if (checked.ok) return { ...checked, resource };
    const passed =
      CHECK_ORDER.indexOf(checked.check) === -1 ? CHECK_ORDER.length : CHECK_ORDER.indexOf(checked.check);
    if (!best || passed > best.passed) best = { failure: checked, passed, index };
  }

  return best!.failure;
}
