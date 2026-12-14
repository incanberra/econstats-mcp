import { providerFetch, AccessError, accessGovernor, providerFor, type Provider } from "./access";

export interface FetchRetryOptions {
  /** Per-attempt timeout in milliseconds (kept active during body read). */
  timeoutMs?: number;
  /** Number of retry attempts after the initial request fails as unavailable. */
  retries?: number;
}

/**
 * Performs a provider-governed fetch with bounded retries on transient
 * `unavailable` failures and a per-attempt timeout that remains active
 * through body consumption while composing any caller AbortSignal.
 */
export async function fetchRetry(
  url: string | URL,
  init?: RequestInit,
  options?: FetchRetryOptions,
): Promise<Response> {
  const timeoutMs = options?.timeoutMs ?? 15000;
  const maxRetries = options?.retries ?? 2;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    // Keep the timeout alive while callers consume the body, not just until headers arrive.
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    try {
      const res = await providerFetch(url, { ...init, signal });
      return res;
    } catch (error) {
      if (error instanceof AccessError && error.kind === "unavailable" && attempt < maxRetries) {
        if (init?.signal?.aborted) throw error;
        await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
        continue;
      }
      throw error;
    }
  }

  throw new Error("fetchRetry exhausted");
}

/**
 * Streams a response body into a Uint8Array while enforcing `maxBytes` BEFORE
 * buffering the entire payload in memory. Wraps stream/body failures in a
 * sanitised `AccessError('unavailable')` so raw errors or secrets never leak.
 */
export async function readBoundedBytes(
  res: Response,
  maxBytes: number,
  provider: Provider,
): Promise<Uint8Array> {
  const limitMb = Math.max(1, Math.round(maxBytes / 1_000_000));
  const contentLength = res.headers?.get?.("content-length");
  if (contentLength && /^\d+$/.test(contentLength) && Number(contentLength) > maxBytes) {
    res.body?.cancel?.().catch(() => {});
    throw new AccessError(provider, "invalid_response", `Response exceeds ${limitMb} MB; narrow the query.`);
  }

  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            void reader.cancel().catch(() => {});
            throw new AccessError(provider, "invalid_response", `Response exceeds ${limitMb} MB; narrow the query.`);
          }
          chunks.push(value);
        }
      }
    } catch (error) {
      if (error instanceof AccessError) throw error;
      await accessGovernor().record(provider, "unavailable").catch(() => {});
      throw new AccessError(provider, "unavailable", "Response body failed or timed out; no partial data returned.");
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  }

  // Fallback for mock Response objects without a ReadableStream body.
  try {
    if (typeof res.arrayBuffer === "function") {
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.byteLength > maxBytes) {
        throw new AccessError(provider, "invalid_response", `Response exceeds ${limitMb} MB; narrow the query.`);
      }
      return bytes;
    }
    const text = await res.text();
    const bytes = new TextEncoder().encode(text);
    if (bytes.byteLength > maxBytes) {
      throw new AccessError(provider, "invalid_response", `Response exceeds ${limitMb} MB; narrow the query.`);
    }
    return bytes;
  } catch (error) {
    if (error instanceof AccessError) throw error;
    await accessGovernor().record(provider, "unavailable").catch(() => {});
    throw new AccessError(provider, "unavailable", "Response body failed or timed out; no partial data returned.");
  }
}

/**
 * Streams a UTF-8 response body up to `maxBytes`, aborting early if exceeded.
 */
export async function readBoundedText(
  res: Response,
  maxBytes: number,
  provider: Provider,
): Promise<string> {
  if (!res.body || typeof res.body.getReader !== "function") {
    // Preserve compatibility with lightweight unit-test mocks that only stub `.text()`.
    try {
      const text = await res.text();
      const limitMb = Math.max(1, Math.round(maxBytes / 1_000_000));
      if (text.length > maxBytes) {
        throw new AccessError(provider, "invalid_response", `Response exceeds ${limitMb} MB; narrow the query.`);
      }
      return text;
    } catch (error) {
      if (error instanceof AccessError) throw error;
      await accessGovernor().record(provider, "unavailable").catch(() => {});
      throw new AccessError(provider, "unavailable", "Response body failed or timed out; no partial data returned.");
    }
  }
  const bytes = await readBoundedBytes(res, maxBytes, provider);
  return new TextDecoder().decode(bytes);
}

/**
 * Convenience helper to derive provider from URL and stream a bounded text body.
 */
export async function fetchBoundedText(
  url: string | URL,
  init?: RequestInit,
  options?: FetchRetryOptions & { maxBytes?: number },
): Promise<{ res: Response; text: string }> {
  const target = new URL(url);
  const provider = providerFor(target);
  const res = await fetchRetry(target, init, options);
  const text = await readBoundedText(res, options?.maxBytes ?? 20_000_000, provider);
  return { res, text };
}
