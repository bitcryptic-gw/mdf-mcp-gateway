/**
 * Reading a `402 Payment Required` body.
 *
 * Everything in this module works on data that arrived from a remote server:
 * the body is parsed in a try/catch, validated against the vendored MDF 0.3.1
 * schema before any field is read from it, and every string that reaches the
 * model is stripped of control characters and bounded.
 *
 * Nothing here makes a network call. URLs that appear in an offer — the
 * resource, a facilitator, an `auth_endpoint` — are shown as text and are never
 * requested. This client surfaces offers; it does not pay them.
 */

import Ajv2020 from "ajv/dist/2020";
import schema from "./vendor/mdf-402.schema.json";
import { cleanText, displayUrl, formatAtomic, formatMsat } from "./safe.ts";
import { textResult, type ToolTextResult } from "./result.ts";

export const MAX_ACCEPTS_SHOWN = 32;
const MAX_FIELD = 200;
const MAX_SUMMARY = 300;

export interface MdfInfo {
  version?: unknown;
  price_summary?: unknown;
  expires_at?: unknown;
  source_bytes?: unknown;
  auth_endpoint?: unknown;
  savings?: { source_bytes?: unknown; markdown_bytes?: unknown; reduction_pct?: unknown };
  token_estimate?: unknown;
  token_estimate_note?: unknown;
}

export interface AcceptEntry {
  scheme?: unknown;
  network?: unknown;
  amount?: unknown;
  asset?: unknown;
  payTo?: unknown;
  maxTimeoutSeconds?: unknown;
  extra?: unknown;
}

export interface OfferDocument {
  x402Version?: unknown;
  error?: unknown;
  resource?: { url?: unknown; mimeType?: unknown; serviceName?: unknown; description?: unknown };
  accepts?: AcceptEntry[];
  extensions?: { mdf?: { info?: MdfInfo } };
}

const ajv = new Ajv2020({ allErrors: true, strict: false, validateFormats: false });
const validateOffer = ajv.compile<OfferDocument>(schema as object);

/**
 * Decimals are only claimed where they are certain: the reference server's
 * built-in asset table for USDC on Base mainnet and Base Sepolia, and the
 * lnbtc rail, whose amounts are millisatoshis by definition.
 */
const USDC_DECIMALS = 6;
const KNOWN_ERC20: Readonly<Record<string, { asset: string; symbol: string }>> = {
  "eip155:8453": { asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", symbol: "USDC" },
  "eip155:84532": { asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", symbol: "USDC" },
};

const LNBTC_PATTERN = /^lnbtc:/;
const TESTNET_NETWORKS = new Set(["eip155:84532"]);

export type ParsedOffer =
  | { ok: true; offer: OfferDocument }
  | { ok: false; reason: string };

function parseJson(text: string): ParsedOffer {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, reason: "body is not a JSON object" };
    }
    return { ok: true, offer: parsed as OfferDocument };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: `body is not valid JSON (${cleanText(message, 120)})` };
  }
}

function decodeBase64Header(value: string): ParsedOffer {
  let text: string;
  try {
    text = Buffer.from(value, "base64").toString("utf8");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: `header is not valid base64 (${cleanText(message, 120)})` };
  }
  if (text.trim() === "") return { ok: false, reason: "header decoded to an empty string" };
  return parseJson(text);
}

/** Order-independent JSON, for comparing the body with the header. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function schemaErrorSummary(): string {
  const errors = validateOffer.errors ?? [];
  const shown = errors.slice(0, 5).map((e) => {
    const path = cleanText(e.instancePath === "" ? "/" : e.instancePath, 120);
    return `  - ${path}: ${cleanText(e.message ?? e.keyword, 160)}`;
  });
  const more = errors.length > shown.length ? `\n  - …and ${errors.length - shown.length} more` : "";
  return shown.length === 0 ? "  - schema validation failed" : shown.join("\n") + more;
}

function amountLine(entry: AcceptEntry): string {
  const amount = typeof entry.amount === "string" ? entry.amount : "";
  const network = typeof entry.network === "string" ? entry.network : "";
  const asset = typeof entry.asset === "string" ? entry.asset : "";
  const scheme = typeof entry.scheme === "string" ? entry.scheme : "";

  if (LNBTC_PATTERN.test(network)) {
    if (amount.length > 40) {
      return `${cleanText(amount, 64)} atomic units — too large to render as a price`;
    }
    const sats = formatMsat(amount);
    return sats === undefined
      ? `${cleanText(amount, MAX_FIELD)} atomic units (not a valid millisatoshi count)`
      : `${cleanText(amount, MAX_FIELD)} millisatoshis = ${sats} sat`;
  }

  const known = KNOWN_ERC20[network];
  if (scheme === "exact" && known && asset.toLowerCase() === known.asset.toLowerCase()) {
    // A 400-digit amount is schema-valid but not a price; refuse to render it
    // as a human figure rather than echoing a wall of digits.
    if (amount.length > 40) {
      return `${cleanText(amount, 64)} atomic units — too large to render as a price`;
    }
    const human = formatAtomic(amount, USDC_DECIMALS);
    if (human !== undefined) {
      return `${human} ${known.symbol} (${cleanText(amount, MAX_FIELD)} atomic units, ${USDC_DECIMALS} decimals)`;
    }
  }

  return `${cleanText(amount, MAX_FIELD)} atomic units — decimals unknown for this asset, not converted`;
}

function renderAccept(entry: AcceptEntry, index: number): string[] {
  const scheme = cleanText(entry.scheme, 64);
  const network = cleanText(entry.network, 64);
  const asset = cleanText(entry.asset, 128);
  const testnet = TESTNET_NETWORKS.has(network) ? " [testnet]" : "";
  return [
    `  ${index}. ${scheme} on ${network}${testnet}`,
    `     asset: ${asset}`,
    `     amount: ${amountLine(entry)}`,
  ];
}

function renderInfo(info: MdfInfo): string[] {
  const lines: string[] = [];
  if (typeof info.price_summary === "string") {
    lines.push(`  price summary: ${cleanText(info.price_summary, MAX_SUMMARY)}`);
  }
  if (typeof info.version === "string") {
    lines.push(`  spec version: ${cleanText(info.version, 32)}`);
  }
  if (typeof info.expires_at === "string") {
    lines.push(`  expires at: ${cleanText(info.expires_at, 40)}`);
  }
  if (typeof info.source_bytes === "number") {
    lines.push(`  source_bytes: ${info.source_bytes}`);
  }
  const savings = info.savings;
  if (savings && typeof savings === "object") {
    const parts: string[] = [];
    if (typeof savings.source_bytes === "number") parts.push(`source_bytes ${savings.source_bytes}`);
    if (typeof savings.markdown_bytes === "number") parts.push(`markdown_bytes ${savings.markdown_bytes}`);
    if (typeof savings.reduction_pct === "number") parts.push(`reduction ${savings.reduction_pct}%`);
    if (parts.length > 0) lines.push(`  savings: ${parts.join(", ")}`);
  }
  if (typeof info.token_estimate === "number") {
    const note =
      typeof info.token_estimate_note === "string"
        ? ` (${cleanText(info.token_estimate_note, MAX_FIELD)})`
        : "";
    lines.push(`  token estimate: ${info.token_estimate}, heuristic only${note}`);
  }
  if (typeof info.auth_endpoint === "string") {
    lines.push(
      `  token tier: paying this section issues a credential at ` +
        `${displayUrl(info.auth_endpoint)} — shown as text, not contacted`
    );
  }
  return lines;
}

export type OfferContext = {
  /** The URL the caller asked for; used only to label the output. */
  requestedUrl: string;
  /** `mdf_version` from /mdf.json, when it was read. */
  mdfVersion?: string;
  /** `PAYMENT-REQUIRED` response header, if present. */
  paymentRequiredHeader: string | null;
  /** `X-MDF-Version` response header, if present. */
  xMdfVersion: string | null;
};

function protocolLine(ctx: OfferContext): string {
  const parts: string[] = [];
  if (ctx.xMdfVersion) parts.push(`X-MDF-Version: ${cleanText(ctx.xMdfVersion, 16)}`);
  if (ctx.mdfVersion) parts.push(`mdf_version: ${cleanText(ctx.mdfVersion, 16)}`);
  return parts.length === 0 ? "" : ` — ${parts.join(", ")}`;
}

const NO_PAY_NOTE =
  "This client does not implement payment: the offer was not accepted, " +
  "nothing was sent to any address in it, and no content was returned.";

/**
 * Render a raw 402 body when its MDF version is outside 0.3.x (or when no
 * version could be read): the offer is surfaced verbatim, bounded, with no
 * attempt to interpret it.
 */
export function renderUnparsedOffer(
  bodyText: string,
  truncated: boolean,
  ctx: OfferContext,
  why: string
): ToolTextResult {
  const note =
    `Payment required (HTTP 402)${protocolLine(ctx)} — ${displayUrl(ctx.requestedUrl, 300)}. ` +
    `${why} The raw body is below. ${NO_PAY_NOTE}`;
  const raw = boundedRaw(bodyText, truncated);
  return textResult(note, raw);
}

function boundedRaw(bodyText: string, truncated: boolean): string {
  const bounded = bodyText.length > 20000 ? `${bodyText.slice(0, 20000)}\n…` : bodyText;
  return truncated ? `${bounded}\n\n[offer body truncated at the client's byte cap]` : bounded;
}

export type LoadedOffer =
  | { ok: true; offer: OfferDocument; notes: string[] }
  | { ok: false; kind: "unreadable"; reason: string }
  | { ok: false; kind: "schema"; errors: string };

/**
 * Parse and validate a 402 body (or, when the body is unreadable, its
 * `PAYMENT-REQUIRED` mirror). Shared by rendering and by the payment path: the
 * payment path must never act on an offer that has not passed the same
 * validation the renderer applies.
 */
export function loadOffer(
  bodyText: string,
  paymentRequiredHeader: string | null
): LoadedOffer {
  const notes: string[] = [];

  let parsed = parseJson(bodyText);
  if (!parsed.ok && paymentRequiredHeader !== null) {
    const fromHeader = decodeBase64Header(paymentRequiredHeader);
    if (fromHeader.ok) {
      notes.push(
        "the body could not be read as JSON, so the PAYMENT-REQUIRED header is shown instead"
      );
      parsed = fromHeader;
    }
  }
  if (!parsed.ok) return { ok: false, kind: "unreadable", reason: parsed.reason };

  const offer = parsed.offer;

  if (paymentRequiredHeader !== null) {
    const fromHeader = decodeBase64Header(paymentRequiredHeader);
    if (!fromHeader.ok) {
      notes.push(`the PAYMENT-REQUIRED header could not be decoded: ${fromHeader.reason}`);
    } else if (canonical(fromHeader.offer) !== canonical(offer)) {
      notes.push("the PAYMENT-REQUIRED header disagrees with the body — showing the body");
    }
  }

  if (!validateOffer(offer)) {
    return { ok: false, kind: "schema", errors: schemaErrorSummary() };
  }

  return { ok: true, offer, notes };
}

/** Order-independent JSON, for hashing and for comparing two offers. */
export function canonicalJson(value: unknown): string {
  return canonical(value);
}

/** A offer with at least one rail to choose from. */
export function isPaidOffer(offer: OfferDocument): boolean {
  return Array.isArray(offer.accepts) && offer.accepts.length > 0;
}

/**
 * Parse, validate and render a 402. The body is authoritative; the header is
 * decoded only to report a disagreement.
 */
export function renderOffer(
  bodyText: string,
  bodyTruncated: boolean,
  ctx: OfferContext
): ToolTextResult {
  const loaded = loadOffer(bodyText, ctx.paymentRequiredHeader);

  if (!loaded.ok) {
    if (loaded.kind === "schema") {
      return textResult(
        `Payment required (HTTP 402)${protocolLine(ctx)} — ${displayUrl(ctx.requestedUrl, 300)}. ` +
          `The offer is not a valid MDF 0.3.1 402 body, so no field from it is shown:\n` +
          `${loaded.errors}\n\n${NO_PAY_NOTE}`
      );
    }
    return renderUnparsedOffer(
      bodyText,
      bodyTruncated,
      ctx,
      `The offer could not be read: ${loaded.reason}.`
    );
  }

  const offer = loaded.offer;
  const notes = loaded.notes;

  const info = offer.extensions?.mdf?.info ?? {};
  const accepts = (offer.accepts ?? []).slice(0, MAX_ACCEPTS_SHOWN);
  const resourceUrl = displayUrl(offer.resource?.url, 300);
  const mimeType = cleanText(offer.resource?.mimeType, 64);
  const serviceName = cleanText(offer.resource?.serviceName, 32);

  const head: string[] = [];
  head.push(
    `Payment required (HTTP 402)${protocolLine(ctx)} — ${
      resourceUrl === "" ? displayUrl(ctx.requestedUrl, 300) : resourceUrl
    }${mimeType === "" ? "" : ` (${mimeType})`}${serviceName === "" ? "" : ` — ${serviceName}`}`
  );
  if (notes.length > 0) head.push(...notes.map((n) => `note: ${n}`));
  head.push(...renderInfo(info));

  const railLines: string[] = [`accepts[] (${offer.accepts?.length ?? 0}):`];
  for (const [index, entry] of accepts.entries()) {
    railLines.push(...renderAccept(entry, index + 1));
  }

  return textResult(head.join("\n"), railLines.join("\n"), NO_PAY_NOTE);
}
