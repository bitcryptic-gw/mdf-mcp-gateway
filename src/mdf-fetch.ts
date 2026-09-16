export type ToolTextResult = {
  content: Array<{ type: "text"; text: string }>;
};

const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const MAX_MDF_JSON_BYTES = 256 * 1024;
const MAX_OFFER_BYTES = 512 * 1024;
const REQUEST_TIMEOUT_MS = 20_000;
const BYTES_PER_TOKEN = 4;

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

function textResult(text: string): ToolTextResult {
  return { content: [{ type: "text", text }] };
}

function truncationSuffix(truncated: boolean): string {
  return truncated ? `\n\n[response truncated at ${MAX_RESPONSE_BYTES} bytes]` : "";
}

async function fetchWithTimeout(
  url: string,
  headers?: Record<string, string>
): Promise<Response> {
  return fetch(url, {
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

async function probeMdf(origin: string): Promise<boolean> {
  try {
    const res = await fetchWithTimeout(`${origin}/mdf.json`, {
      Accept: "application/json",
    });
    if (!res.ok) return false;
    const { text } = await readBounded(res, MAX_MDF_JSON_BYTES);
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

async function plainFetch(url: string): Promise<ToolTextResult> {
  let res: Response;
  try {
    res = await fetchWithTimeout(url);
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

async function offerResult(res: Response): Promise<ToolTextResult> {
  let raw: string;
  let truncated: boolean;
  try {
    const body = await readBounded(res, MAX_OFFER_BYTES);
    raw = body.text;
    truncated = body.truncated;
  } catch (err) {
    return textResult(`mdf_fetch: payment required (HTTP 402), but the offer could not be read: ${errorMessage(err)}`);
  }

  let surface = raw;
  let detail = "";
  try {
    const parsed: unknown = JSON.parse(raw);
    surface = JSON.stringify(parsed, null, 2);
    if (parsed && typeof parsed === "object") {
      const offer = parsed as Record<string, unknown>;
      const payment = (offer.payment ?? {}) as Record<string, unknown>;
      const amount = typeof payment.amount === "string" ? payment.amount : undefined;
      const currency = typeof payment.currency === "string" ? payment.currency : undefined;
      const rail = typeof payment.rail === "string" ? payment.rail : undefined;
      const reason = typeof offer.reason === "string" ? offer.reason : undefined;
      if (amount && currency) {
        detail = `: ${amount} ${currency}${rail ? ` (${rail})` : ""}`;
      } else if (reason) {
        detail = `: ${reason}`;
      }
    }
  } catch {}

  const note =
    `Payment required (HTTP 402)${detail}. This build does not implement payment — ` +
    `the offer was not accepted and no content was returned.`;
  return { content: [{ type: "text", text: note }, { type: "text", text: surface }] };
}

function summaryFooter(bytes: number, sourceBytes: number | undefined, truncated: boolean): string {
  const lines = ["---", "MDF fetch summary", `bytes returned: ${bytes}`];
  if (sourceBytes !== undefined) {
    lines.push(`source_bytes: ${sourceBytes}`);
    const saved = Math.max(0, Math.round((sourceBytes - bytes) / BYTES_PER_TOKEN));
    lines.push(`estimated tokens saved: ${saved}`);
  }
  if (truncated) lines.push(`note: response truncated at ${MAX_RESPONSE_BYTES} bytes`);
  return lines.join("\n");
}

export async function mdfFetch(rawUrl: string): Promise<ToolTextResult> {
  if (!isValidHttpUrl(rawUrl)) {
    return textResult(`mdf_fetch: not a valid absolute http(s) URL: ${rawUrl}`);
  }

  const target = new URL(rawUrl);
  const mdfAvailable = await probeMdf(target.origin);
  if (!mdfAvailable) {
    return plainFetch(rawUrl);
  }

  let res: Response;
  try {
    res = await fetchWithTimeout(rawUrl, { Accept: "text/markdown" });
  } catch (err) {
    return textResult(`mdf_fetch: request to ${rawUrl} failed: ${errorMessage(err)}`);
  }

  if (res.status === 402) {
    return offerResult(res);
  }

  if (res.status !== 200) {
    return plainFetch(rawUrl);
  }

  let body: { text: string; bytes: number; truncated: boolean };
  try {
    body = await readBounded(res);
  } catch (err) {
    return textResult(`mdf_fetch: failed to read response from ${rawUrl}: ${errorMessage(err)}`);
  }

  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.includes("markdown")) {
    return textResult(body.text + truncationSuffix(body.truncated));
  }

  const sourceBytesHeader = res.headers.get("x-mdf-source-bytes");
  const parsedSource = sourceBytesHeader === null ? Number.NaN : Number.parseInt(sourceBytesHeader, 10);
  const sourceBytes = Number.isFinite(parsedSource) ? parsedSource : undefined;

  return {
    content: [
      { type: "text", text: body.text },
      { type: "text", text: summaryFooter(body.bytes, sourceBytes, body.truncated) },
    ],
  };
}
