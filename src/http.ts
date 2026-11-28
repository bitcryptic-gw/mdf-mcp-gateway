/** HTTP plumbing shared by the fetch path and the payment path. */

export const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
export const MAX_MDF_JSON_BYTES = 256 * 1024;
export const MAX_OFFER_BYTES = 512 * 1024;
export const REQUEST_TIMEOUT_MS = 20_000;

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export const defaultFetch: FetchLike = (url, init) => fetch(url, init);

export type RequestOptions = {
  /** Defaults to "follow"; the payment path uses "manual" on purpose. */
  redirect?: RequestRedirect;
};

export async function fetchWithTimeout(
  fetchImpl: FetchLike,
  url: string,
  headers?: Record<string, string>,
  options: RequestOptions = {}
): Promise<Response> {
  return fetchImpl(url, {
    headers,
    redirect: options.redirect ?? "follow",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
}

export async function readBounded(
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
