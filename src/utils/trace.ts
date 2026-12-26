import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";

export interface SpanRecord {
  name: string;
  startMs: number;
  durationMs: number;
  attrs?: Record<string, unknown>;
}

export class Trace {
  readonly id: string;
  readonly name: string;
  private readonly startedAt = Date.now();
  private readonly spans: SpanRecord[] = [];

  constructor(name: string, id?: string) {
    this.name = name;
    this.id = id ?? randomUUID();
  }

  addSpan(name: string, startedAt: number, attrs?: Record<string, unknown>): void {
    this.spans.push({ name, startMs: startedAt, durationMs: Date.now() - startedAt, attrs });
  }

  async span<T>(name: string, fn: () => Promise<T>, attrs?: Record<string, unknown>): Promise<T> {
    const startedAt = Date.now();
    try {
      const result = await fn();
      this.addSpan(name, startedAt, { ...attrs, ok: true });
      return result;
    } catch (err) {
      this.addSpan(name, startedAt, {
        ...attrs,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  toJSON(attrs: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      traceId: this.id,
      name: this.name,
      durationMs: Date.now() - this.startedAt,
      spans: this.spans,
      ...attrs,
    };
  }

  emit(attrs: Record<string, unknown> = {}): void {
    const payload = JSON.stringify(this.toJSON(attrs));
    console.log(`TRACE ${payload}`);
    const sink = process.env.TRACE_LOG_FILE;
    if (sink) {
      try {
        appendFileSync(sink, `${payload}\n`);
      } catch (err) {
        console.warn(`trace sink write failed: ${err instanceof Error ? err.message : err}`);
      }
    }
  }
}
