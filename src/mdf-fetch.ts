import { textResult, type ToolTextResult } from "./result.ts";
import { cleanText, displayUrl } from "./safe.ts";
import { renderOffer, renderUnparsedOffer, type OfferContext } from "./offer.ts";
import {
  MAX_MDF_JSON_BYTES,
  MAX_OFFER_BYTES,
  defaultFetch,
  fetchWithTimeout,
  readBounded,
  type FetchLike,
} from "./http.ts";
import { sourceBytesFromHeader, summaryFooter, truncationSuffix } from "./render.ts";
import { handlePricedOffer, type PaymentRuntime } from "./payments/flow.ts";

export type { FetchLike };

export type MdfFetchOptions = {
  /** Test seam. Defaults to the global fetch. */
  fetchImpl?: FetchLike;
  /** Present only when payments are enabled and the startup checks passed. */
  payments?: PaymentRuntime;
  /** The token from a previous quote. Pays that quote when it is valid. */
  confirmToken?: string;
};

export function isValidHttpUrl(value: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  return parsed.protocol === "http:" || parsed.protocol === "https:";
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export type Discovery = {
  /** The origin serves a parseable /mdf.json. */
  mdf: boolean;
  /** `mdf_version` from that document, when it is a string. */
  mdfVersion?: string;
};

/** One request, to the target's own origin, to see whether it publishes MDF. */
async function probeMdf(origin: string, fetchImpl: FetchLike): Promise<Discovery> {
  try {
    const res = await fetchWithTimeout(fetchImpl, `${origin}/mdf.json`, {
      Accept: "application/json",
    });
    if (!res.ok) return { mdf: false };
    const { text } = await readBounded(res, MAX_MDF_JSON_BYTES);
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { mdf: false };
    }
    const version = (parsed as Record<string, unknown>).mdf_version;
    return typeof version === "string"
      ? { mdf: true, mdfVersion: cleanText(version, 32) }
      : { mdf: true };
  } catch {
    return { mdf: false };
  }
}

/** 0.3.x is the only shape whose offers this build can read. */
function offersSupported(mdfVersion: string | undefined): boolean {
  return mdfVersion !== undefined && /^0\.3\./.test(mdfVersion);
}

async function plainFetch(url: string, fetchImpl: FetchLike): Promise<ToolTextResult> {
  let res: Response;
  try {
    res = await fetchWithTimeout(fetchImpl, url);
  } catch (err) {
    return textResult(`mdf_fetch: request to ${url} failed: ${errorMessage(err)}`);
  }

  try {
    const body = await readBounded(res);
    const prefix = res.ok ? "" : `HTTP ${res.status} ${res.statusText}\n\n`;
    return textResult(prefix + body.text + truncationSuffix(body.truncated));
  } catch (err) {
    return textResult(`mdf_fetch: failed to read response from ${url}: ${errorMessage(err)}`);
  }
}

function retryAfterSeconds(value: string | null): string | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (/^[0-9]{1,9}$/.test(trimmed)) return `${trimmed} s`;
  return cleanText(trimmed, 64);
}

function unavailable(res: Response, url: string): ToolTextResult {
  const retry = retryAfterSeconds(res.headers.get("retry-after"));
  const when = retry === undefined ? "no Retry-After was given" : `retry after ${retry}`;
  return textResult(
    `mdf_fetch: ${url} is temporarily unavailable (HTTP 503), ${when}. ` +
      "Nothing was retried; try again later."
  );
}

export async function mdfFetch(
  rawUrl: string,
  options: MdfFetchOptions = {}
): Promise<ToolTextResult> {
  const fetchImpl = options.fetchImpl ?? defaultFetch;

  if (!isValidHttpUrl(rawUrl)) {
    return textResult(`mdf_fetch: not a valid absolute http(s) URL: ${displayUrl(rawUrl, 300)}`);
  }

  const target = new URL(rawUrl);
  const discovery = await probeMdf(target.origin, fetchImpl);
  if (!discovery.mdf) {
    return plainFetch(rawUrl, fetchImpl);
  }

  let res: Response;
  try {
    res = await fetchWithTimeout(fetchImpl, rawUrl, { Accept: "text/markdown" });
  } catch (err) {
    return textResult(`mdf_fetch: request to ${rawUrl} failed: ${errorMessage(err)}`);
  }

  const xMdfVersion = res.headers.get("x-mdf-version");

  if (res.status === 402) {
    const ctx: OfferContext = {
      requestedUrl: rawUrl,
      mdfVersion: discovery.mdfVersion,
      paymentRequiredHeader: res.headers.get("payment-required"),
      xMdfVersion,
    };
    let body: { text: string; bytes: number; truncated: boolean };
    try {
      body = await readBounded(res, MAX_OFFER_BYTES);
    } catch (err) {
      return textResult(
        `mdf_fetch: payment required (HTTP 402), but the offer could not be read: ${errorMessage(err)}`
      );
    }
    if (!offersSupported(discovery.mdfVersion)) {
      const version = discovery.mdfVersion ?? "unknown";
      return renderUnparsedOffer(
        body.text,
        body.truncated,
        ctx,
        `This site declares MDF version ${cleanText(version, 32)}, which this build does not ` +
          "parse offers for (it reads 0.3.x)."
      );
    }
    if (options.payments) {
      return handlePricedOffer({
        url: rawUrl,
        fetchImpl,
        runtime: options.payments,
        confirmToken: options.confirmToken,
        first: { bodyText: body.text, ctx, bodyTruncated: body.truncated },
      });
    }
    return renderOffer(body.text, body.truncated, ctx);
  }

  if (res.status === 503) {
    return unavailable(res, rawUrl);
  }

  let body: { text: string; bytes: number; truncated: boolean };
  try {
    body = await readBounded(res);
  } catch (err) {
    return textResult(`mdf_fetch: failed to read response from ${rawUrl}: ${errorMessage(err)}`);
  }

  if (res.status !== 200) {
    return textResult(
      `HTTP ${res.status} ${res.statusText}\n\n` + body.text + truncationSuffix(body.truncated)
    );
  }

  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.includes("markdown")) {
    return textResult(body.text + truncationSuffix(body.truncated));
  }

  const sourceBytes = sourceBytesFromHeader(res.headers.get("x-mdf-source-bytes"));

  return textResult(
    body.text,
    summaryFooter(body.bytes, sourceBytes, xMdfVersion, body.truncated)
  );
}
