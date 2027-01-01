import { Pool } from "pg";
import { RDSDataClient, ExecuteStatementCommand, type SqlParameter, type Field } from "@aws-sdk/client-rds-data";
import { DeadlineError } from "../utils/deadline.js";

export const LOCAL_DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://postgres:newsbot@localhost:5433/newsbot";

export interface QueryResult {
  rows: Record<string, any>[];
}

export interface QueryOptions {
  deadline?: number;
}

export interface DbAdapter {
  query(text: string, params?: unknown[], options?: QueryOptions): Promise<QueryResult>;
  end(): Promise<void>;
}

let localPool: Pool | null = null;
let dataClient: RDSDataClient | null = null;

function useDataApi(): boolean {
  return Boolean(
    !process.env.DATABASE_URL &&
      process.env.RDS_CLUSTER_ARN &&
      process.env.RDS_SECRET_ARN &&
      process.env.RDS_DATABASE,
  );
}

function toField(value: unknown): Field {
  if (value === null || value === undefined) return { isNull: true };
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "boolean") return { booleanValue: value };
  if (typeof value === "number") {
    return Number.isInteger(value) ? { longValue: value } : { doubleValue: value };
  }
  return { stringValue: String(value) };
}

function fromField(field?: any): any {
  if (!field || field.isNull) return null;
  if (field.stringValue !== undefined) return field.stringValue;
  if (field.longValue !== undefined) return field.longValue;
  if (field.doubleValue !== undefined) return field.doubleValue;
  if (field.booleanValue !== undefined) return field.booleanValue;
  if (field.arrayValue !== undefined) return (field.arrayValue?.arrayValues ?? []).map((v: any) => fromField(v ?? undefined));
  return null;
}

function rewritePlaceholders(sqlText: string, params: unknown[]): { sql: string; parameters: SqlParameter[] } {
  const parameters: SqlParameter[] = params.map((value, index) => ({
    name: `p${index + 1}`,
    value: toField(value),
  }));
  const sql = sqlText.replace(/\$(\d+)/g, (_, n) => `:p${n}`);
  return { sql, parameters };
}

async function dataApiQuery(sqlText: string, params: unknown[], options: QueryOptions = {}): Promise<QueryResult> {
  if (!dataClient) dataClient = new RDSDataClient({});

  const { sql, parameters } = rewritePlaceholders(sqlText, params);
  const command = new ExecuteStatementCommand({
    resourceArn: process.env.RDS_CLUSTER_ARN,
    secretArn: process.env.RDS_SECRET_ARN,
    database: process.env.RDS_DATABASE,
    sql,
    parameters,
    formatRecordsAs: "JSON",
  });

  // Aurora Serverless v2 scales to zero when idle. Data API returns
  // DatabaseResumingException while it wakes up (~10-30s), so wait and retry
  // within the caller's deadline instead of failing the tool call.
  const maxResumeWaitMs = 25_000;
  const resumeStartedAt = Date.now();
  let out;
  for (;;) {
    const now = Date.now();
    const remaining = options.deadline ? options.deadline - now : Infinity;
    if (remaining <= 0) throw new DeadlineError(0);
    try {
      const sendOptions = Number.isFinite(remaining)
        ? { abortSignal: AbortSignal.timeout(Math.max(1, remaining)) }
        : undefined;
      out = await dataClient.send(command, sendOptions);
      break;
    } catch (err) {
      if (options.deadline && Date.now() >= options.deadline) throw new DeadlineError(0);
      const name = err instanceof Error ? err.name : "";
      const message = err instanceof Error ? err.message : String(err);
      const resuming =
        name === "DatabaseResumingException" || /resuming after being auto-paused/i.test(message);
      const elapsedMs = Date.now() - resumeStartedAt;
      if (!resuming || elapsedMs >= maxResumeWaitMs) throw err;
      const remainingBudget = options.deadline ? options.deadline - Date.now() : Infinity;
      const wait = Math.min(2000, maxResumeWaitMs - elapsedMs, remainingBudget);
      if (wait <= 0) throw err;
      console.error(`Aurora resuming; waiting ${wait}ms (${elapsedMs}ms waited so far)`);
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }

  if (out.formattedRecords) {
    return { rows: JSON.parse(out.formattedRecords) as Record<string, any>[] };
  }

  if (!out.records || !out.columnMetadata) return { rows: [] };
  const columns = out.columnMetadata.map((c) => c.name ?? c.label ?? "");
  const rows = out.records.map((record) => {
    const row: Record<string, any> = {};
    record.forEach((field, index) => {
      row[columns[index]] = fromField(field);
    });
    return row;
  });
  return { rows };
}

let localPoolRefs = 0;

async function localQuery(sqlText: string, params: unknown[], options: QueryOptions = {}): Promise<QueryResult> {
  if (!localPool) {
    localPool = new Pool({
      connectionString: LOCAL_DATABASE_URL,
      max: 3,
      connectionTimeoutMillis: 3_000,
      idleTimeoutMillis: 30_000,
    });
  }
  const remaining = options.deadline ? options.deadline - Date.now() : undefined;
  if (remaining !== undefined && remaining <= 0) throw new DeadlineError(0);
  const result =
    remaining !== undefined
      ? await localPool.query({
          text: sqlText,
          values: params,
          query_timeout: Math.max(1, remaining),
        } as never)
      : await localPool.query(sqlText, params);
  return result as unknown as QueryResult;
}

export async function query(
  text: string,
  params: unknown[] = [],
  options: QueryOptions = {},
): Promise<QueryResult> {
  return useDataApi() ? dataApiQuery(text, params, options) : localQuery(text, params, options);
}

export function createPool(): DbAdapter {
  localPoolRefs++;
  let ended = false;
  return {
    query: (text: string, params: unknown[] = [], options: QueryOptions = {}) => query(text, params, options),
    end: async () => {
      if (ended) return;
      ended = true;
      localPoolRefs = Math.max(0, localPoolRefs - 1);
      if (localPool && localPoolRefs === 0 && !useDataApi()) {
        await localPool.end();
        localPool = null;
      }
    },
  };
}
