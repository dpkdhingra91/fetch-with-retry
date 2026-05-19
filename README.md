# fetch-with-retry

A `fetch()` wrapper that handles the things plain `fetch` doesn't: timeout-per-attempt, automatic retry on 502/503/504, optional auth header injection, optional proxy fallback on 5xx, and observability hooks for everything.

No dependencies. Browser-friendly (works without polyfills on modern browsers; ships an `AbortSignal.any` polyfill for older ones).

## Install

```bash
npm install fetch-with-retry
```

## Quickstart

```js
import { createFetchWithRetry } from "fetch-with-retry";

const fetchWithRetry = createFetchWithRetry({
  maxRetries: 2,
  retryDelaysMs: [1000, 2000],
  timeoutMs: 15_000,
});

const response = await fetchWithRetry("/api/users/me");
const data = await response.json();
```

## With Firebase auth + Sentry observability

```js
import { createFetchWithRetry } from "fetch-with-retry";
import { auth } from "./firebase";
import { captureMessage, captureException } from "@sentry/browser";

const fetchWithRetry = createFetchWithRetry({
  getAuthToken: async () => {
    const user = auth.currentUser;
    if (!user) return { token: null, uid: null };
    return { token: await user.getIdToken(), uid: user.uid };
  },
  onSlowRequest: ({ url, durationMs, status }) => {
    captureMessage("api.request.slow", { extra: { url, durationMs, status } });
  },
  onRetry: ({ url, attempt, status, reason }) => {
    captureMessage("api.request.retry", { extra: { url, attempt, status, reason } });
  },
  onTimeout: ({ url, attempt, timeoutMs }) => {
    captureMessage("api.request.timeout", { extra: { url, attempt, timeoutMs } });
  },
  onError: ({ url, error, source }) => {
    captureException(error, { extra: { url, source } });
  },
});
```

## With proxy fallback (Next.js API routes → direct backend)

If your app calls a Next.js API proxy that sometimes 5xx's (because the proxy is overloaded, but the backend itself is fine), you can fall back to the direct URL:

```js
const fetchWithRetry = createFetchWithRetry({
  proxyFallback: ({ url, status }) => {
    // Rewrite `/api/proxy/python/foo` → `https://python.example.com/foo`
    if (url.startsWith("/api/proxy/python")) {
      return `https://python.example.com${url.slice("/api/proxy/python".length)}`;
    }
    return null;
  },
});
```

On a 5xx from the proxy, the request is re-attempted against the direct URL. If the direct call returns 2xx, you get that response — the user never notices the proxy was sick.

## Configuration reference

```js
createFetchWithRetry({
  maxRetries: 2,                              // attempts after the first one
  retryDelaysMs: [1000, 2000],                // backoff between retries
  timeoutMs: 15_000,                          // per-attempt timeout
  slowRequestThresholdMs: 5000,               // calls onSlowRequest above this
  retryableStatuses: new Set([502, 503, 504]),

  // All callbacks are optional. They get called; this lib doesn't care what they do.
  getAuthToken: async () => ({ token, uid }),
  onSlowRequest: ({ url, method, durationMs, status, attempt }) => {},
  onRetry: ({ url, attempt, reason, status }) => {},
  onTimeout: ({ url, attempt, timeoutMs }) => {},
  onError: ({ url, error, source }) => {},
  proxyFallback: ({ url, status }) => fallbackUrl_or_null,
});
```

## Per-request overrides

```js
await fetchWithRetry("/api/slow", { timeoutMs: 60_000 });
await fetchWithRetry("/api/critical", { signal: someAbortController.signal });
```

The caller's `signal` is honored — if you abort the controller, the request stops immediately (no retries). Useful for React component unmount.

## When NOT to use this

- You want **streaming** responses — this wrapper buffers the full body once per attempt; partial-bytes-then-retry isn't safe in general.
- You want **idempotency keys** for POSTs that should retry safely on 503 — add an `Idempotency-Key` header yourself in `options.headers`.
- You're on Node and want HTTP/2 pooling, agents, etc. — use `undici` or `got` directly.

## License

MIT — see [LICENSE](LICENSE).
