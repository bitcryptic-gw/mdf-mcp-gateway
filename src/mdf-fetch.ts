import { textResult, type ToolTextResult } from "./result.ts";
import { cleanText, displayUrl } from "./safe.ts";
import { renderOffer, renderUnparsedOffer, type OfferContext } from "./offer.ts";

const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const MAX_MDF_JSON_BYTES = 256 * 1024;
const MAX_OFFER_BYTES = 512 * 1024;
const REQUEST_TIMEOUT_MS = 20_000;
const BYTES_PER_TOKEN = 4;

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export type MdfFetchOptions = {
  /** Test seam. Defaults to the global fetch. */
  fetchImpl?: FetchLike;
};

const defaultFetch: FetchLike = (url, init) => fetch(url, init);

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

function truncationSuffix(truncated: boolean): string {
  return truncated ? `\n\n[response truncated at ${MAX_RESPONSE_BYTES} bytes]` : "";
}

async function fetchWithTimeout(
  fetchImpl: FetchLike,
  url: string,
  headers?: Record<string, string>
): Promise<Response> {
  return fetchImpl(url, {
    headers,
    redirect: "follow",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
}

async function readBounded(
  res: Response,
  max = MAX_RESPONSE_BYTES
): Promise<{ text: string; bytes: number; truncated: boolean }> {
  const reader = res.body?.getReader();
  if (!reader) return { text: "", bytes: 0, truncated: false };

  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let truncated = false;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (bytes + value.byteLength > max) {
      chunks.push(value.subarray(0, max - bytes));
      bytes = max;
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    bytes += value.byteLength;
  }

  const merged = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return { text: new TextDecoder().decode(merged), bytes, truncated };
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

function summaryFooter(
  bytes: number,
  sourceBytes: number | undefined,
  xMdfVersion: string | null,
  truncated: boolean
): string {
  const lines = ["---", "MDF fetch summary", `bytes returned: ${bytes}`];
  if (sourceBytes !== undefined) {
    lines.push(`source_bytes: ${sourceBytes} (HTML representation)`);
    const saved = Math.max(0, Math.round((sourceBytes - bytes) / BYTES_PER_TOKEN));
    lines.push(`estimated tokens saved: ~${saved} (bytes/4 heuristic)`);
  }
  if (xMdfVersion !== null) lines.push(`X-MDF-Version: ${cleanText(xMdfVersion, 16)}`);
  if (truncated) lines.push(`note: response truncated at ${MAX_RESPONSE_BYTES} bytes`);
  return lines.join("\n");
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

  // 0.3.1 exposes source_bytes for a 200-with-markdown as a header
  // (CONCEPT.md, "Response Value Signalling": X-MDF-Source-Bytes).
  const sourceBytesHeader = res.headers.get("x-mdf-source-bytes");
  const parsedSource = sourceBytesHeader === null ? Number.NaN : Number.parseInt(sourceBytesHeader, 10);
  const sourceBytes = Number.isFinite(parsedSource) && parsedSource >= 0 ? parsedSource : undefined;

  return textResult(
    body.text,
    summaryFooter(body.bytes, sourceBytes, xMdfVersion, body.truncated)
  );
}
