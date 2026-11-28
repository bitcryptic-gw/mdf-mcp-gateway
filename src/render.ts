/** Output helpers shared by the free path and the paid path. */

import { cleanText } from "./safe.ts";
import { MAX_RESPONSE_BYTES } from "./http.ts";
import { textResult, type ToolTextResult } from "./result.ts";

const BYTES_PER_TOKEN = 4;

export function truncationSuffix(truncated: boolean): string {
  return truncated ? `\n\n[response truncated at ${MAX_RESPONSE_BYTES} bytes]` : "";
}

export function summaryFooter(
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

/**
 * `source_bytes` for a 200-with-markdown, from the header 0.3.1 defines for a
 * response whose body cannot carry a field (CONCEPT.md, "Response Value
 * Signalling": X-MDF-Source-Bytes).
 */
export function sourceBytesFromHeader(value: string | null): number | undefined {
  if (value === null) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

/**
 * A 200 response: the markdown with the summary footer, or the body as received
 * when the site did not send markdown. Shared so the paid path renders a 200
 * exactly as the free path does.
 */
export function okResult(
  res: Response,
  body: { text: string; bytes: number; truncated: boolean }
): ToolTextResult {
  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.includes("markdown")) {
    return textResult(body.text + truncationSuffix(body.truncated));
  }
  return textResult(
    body.text,
    summaryFooter(
      body.bytes,
      sourceBytesFromHeader(res.headers.get("x-mdf-source-bytes")),
      res.headers.get("x-mdf-version"),
      body.truncated
    )
  );
}
