export class DeadlineError extends Error {
  constructor(ms: number) {
    super(ms > 0 ? `LLM call exceeded ${ms}ms deadline` : "deadline exceeded")
    this.name = "DeadlineError"
  }
}

export async function withDeadline<T>(ms: number, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new DeadlineError(ms)), ms)

  try {
    return await fn(controller.signal)
  } finally {
    clearTimeout(timer)
  }
}
export function remainingMs(deadline: number, floorMs = 0): number {
  const ms = deadline - Date.now()
  if (ms <= 0) throw new DeadlineError(0)
  return Math.max(floorMs, ms)
}