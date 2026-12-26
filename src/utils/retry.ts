export interface RetryOptions {
  retries?: number
  baseMs?: number
  maxMs?: number
  onRetry?: (attempt: number, err: unknown, delayMs: number) => void
}

function retryAfterMs(err: unknown): number | undefined {
  if (!(err instanceof Error)) return undefined
  const headers = (err as { headers?: Headers }).headers
  const msHeader = headers?.get("retry-after-ms")
  if (msHeader) {
    const ms = Number(msHeader)
    if (Number.isFinite(ms)) return ms
  }
  const raw = headers?.get("retry-after")
  if (!raw) return undefined
  const n = Number(raw)
  if (Number.isFinite(n)) return n * 1000
  const at = Date.parse(raw)
  return Number.isNaN(at) ? undefined : at - Date.now()
}

export function isRetryableError(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  if (err.name === "APIUserAbortError" || err.name === "AbortError") return false
  if (err.name === "APIConnectionError" || err.name === "APIConnectionTimeoutError") return true

  const status = (err as { status?: unknown }).status
  return typeof status === "number" && (status === 429 || status >= 500)
}

export async function withRetry<T>(fn: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const retries = options.retries ?? 2
  const baseMs = options.baseMs ?? 500
  const maxMs = options.maxMs ?? 8000

  for (let attempt = 0; ; attempt++) {
    try {
      return await fn()
    } catch (err) {
      if (attempt >= retries || !isRetryableError(err)) throw err

      const hinted = retryAfterMs(err)
      const exponential = Math.min(maxMs, baseMs * 2 ** attempt)
      const delayMs = Math.round(Math.min(maxMs, hinted ?? exponential) * (0.5 + Math.random() * 0.5))

      options.onRetry?.(attempt + 1, err, delayMs)
      await new Promise((resolve) => setTimeout(resolve, delayMs))
    }
  }
}
