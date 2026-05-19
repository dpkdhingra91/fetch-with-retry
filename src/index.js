/**
 * fetch-with-retry — fetch() wrapper with per-attempt timeout, automatic retry
 * on 502/503/504, optional proxy fallback, and pluggable auth/observability.
 *
 * Goals:
 *   - Browser-friendly (uses AbortController + AbortSignal.any, polyfill included)
 *   - No third-party deps
 *   - Pluggable: you provide getAuthToken / onSlowRequest / onError callbacks
 *   - Honest about what's happening — every retry/timeout/fallback gets a hook
 */

const RETRYABLE_STATUSES = new Set([502, 503, 504]);

const DEFAULTS = {
  maxRetries: 2,
  retryDelaysMs: [1000, 2000],   // backoff between retry attempts
  timeoutMs: 15_000,             // per-attempt timeout
  slowRequestThresholdMs: 5000,  // logs "slow" warnings above this
  retryableStatuses: RETRYABLE_STATUSES,
  // Optional async callable: () => ({ token, uid })
  getAuthToken: null,
  // Optional callable: ({ url, durationMs, status, attempt }) => void
  onSlowRequest: null,
  // Optional callable: ({ url, attempt, reason, status }) => void
  onRetry: null,
  // Optional callable: ({ url, attempt, timeoutMs }) => void
  onTimeout: null,
  // Optional callable: ({ url, error, source }) => void
  onError: null,
  // Optional callable that returns a fallback URL or null:
  //   ({ url, status }) => fallbackUrl | null
  proxyFallback: null,
};

// Polyfill for AbortSignal.any (pre-Chrome 116 / Safari 17.4).
const abortSignalAny = (signals) => {
  if (typeof AbortSignal.any === "function") return AbortSignal.any(signals);
  const controller = new AbortController();
  for (const sig of signals) {
    if (sig?.aborted) {
      controller.abort(sig.reason);
      return controller.signal;
    }
    sig?.addEventListener("abort", () => controller.abort(sig.reason), { once: true });
  }
  return controller.signal;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sanitizeRequestUrl(url) {
  if (typeof url !== "string") return url;
  const trimmed = url.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * Make a resilient fetch wrapper preconfigured with your auth + observability.
 *
 * @param {object} [config] - overrides for DEFAULTS
 * @returns {(url: string, options?: RequestInit & { timeoutMs?: number }) => Promise<Response>}
 */
export function createFetchWithRetry(config = {}) {
  const opts = { ...DEFAULTS, ...config };

  return async function fetchWithRetry(url, options = {}) {
    const sanitizedUrl = sanitizeRequestUrl(url);
    const method = options.method ? options.method.toUpperCase() : "GET";

    // Inject auth header if configured.
    let token = null;
    let uid = null;
    if (opts.getAuthToken) {
      const auth = await opts.getAuthToken();
      token = auth?.token || null;
      uid = auth?.uid || null;
    }

    const headers = {
      ...(options.headers || {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };

    const externalSignal = options.signal;
    const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : opts.timeoutMs;

    const { signal: _ignored, timeoutMs: _ignoredTimeout, ...restOptions } = options;
    const baseFetchOptions = { ...restOptions, method, headers };

    let finalUrl = sanitizedUrl;
    let lastResponse;

    for (let attempt = 0; attempt <= opts.maxRetries; attempt++) {
      const timeoutController = new AbortController();
      const timeoutId = setTimeout(() => timeoutController.abort(), timeoutMs);

      const signals = [timeoutController.signal];
      if (externalSignal) signals.push(externalSignal);
      const combinedSignal = abortSignalAny(signals);

      const fetchOptions = { ...baseFetchOptions, signal: combinedSignal };

      try {
        const start = performance.now();
        let response = await fetch(finalUrl, fetchOptions);
        const durationMs = Math.round(performance.now() - start);
        clearTimeout(timeoutId);

        if (durationMs > opts.slowRequestThresholdMs) {
          opts.onSlowRequest?.({ url: finalUrl, method, durationMs, status: response.status, attempt });
        }

        // Optional proxy fallback — try a different URL on 5xx.
        if (opts.proxyFallback && response.status >= 500) {
          const fallbackUrl = opts.proxyFallback({ url: finalUrl, status: response.status });
          if (fallbackUrl) {
            try {
              const fallbackResponse = await fetch(fallbackUrl, fetchOptions);
              if (fallbackResponse.ok || fallbackResponse.status < 500) {
                response = fallbackResponse;
              }
            } catch (fallbackError) {
              if (fallbackError.name === "AbortError") throw fallbackError;
              opts.onError?.({ url: fallbackUrl, error: fallbackError, source: "proxyFallback" });
            }
          }
        }

        lastResponse = response;

        if (opts.retryableStatuses.has(response.status) && attempt < opts.maxRetries) {
          opts.onRetry?.({ url: finalUrl, attempt: attempt + 1, reason: "status", status: response.status });
          await sleep(opts.retryDelaysMs[attempt] || 1000);
          continue;
        }

        return response;
      } catch (error) {
        clearTimeout(timeoutId);

        // Caller-initiated abort (e.g. component unmount) — propagate, no retry.
        if (externalSignal?.aborted) throw error;

        // Our own timeout fired.
        if (timeoutController.signal.aborted) {
          opts.onTimeout?.({ url: finalUrl, attempt: attempt + 1, timeoutMs });
        }

        if (attempt < opts.maxRetries) {
          opts.onRetry?.({ url: finalUrl, attempt: attempt + 1, reason: "error", status: null });
          await sleep(opts.retryDelaysMs[attempt] || 1000);
          continue;
        }

        opts.onError?.({ url: finalUrl, error, source: "fetchWithRetry" });
        throw error;
      }
    }

    return lastResponse;
  };
}

// Default export: a no-config instance using stock defaults (no auth, no observability).
export default createFetchWithRetry();
