export class DeadlineError extends Error {
  constructor(ms: number) {
    super(ms > 0 ? `LLM call exceeded ${ms}ms deadline` : "deadline exceeded")
    this.name = "DeadlineError"
  }
}

export async function withDeadline<T>(ms: number, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (ms <= 0) throw new DeadlineError(0)
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined

  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new DeadlineError(ms)
      controller.abort(err)
      reject(err)
    }, ms)
  })

  const fnPromise = Promise.resolve().then(() => fn(controller.signal))
  // Avoid an unhandled rejection if the timeout wins the race.
  fnPromise.catch(() => {})

  try {
    return await Promise.race([fnPromise, timeoutPromise])
  } catch (err) {
    // SDKs (e.g. Anthropic) throw their own abort error when the signal fires;
    // normalize it so callers can reliably detect a deadline.
    if (controller.signal.aborted && !(err instanceof DeadlineError)) {
      throw new DeadlineError(ms)
    }
    throw err
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export function remainingMs(deadline: number, floorMs = 0): number {
  const ms = deadline - Date.now()
  if (ms <= 0) throw new DeadlineError(0)
  return Math.max(floorMs, ms)
}
