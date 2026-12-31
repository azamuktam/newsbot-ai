import { createInterface } from "node:readline";
import { handleMcpRequest } from "../mcp/server.js";
import type { ToolContext } from "../admin/tools.js";

// MCP uses stdout strictly for JSON-RPC. Route all diagnostic logging to stderr.
console.log = (...args: unknown[]) => console.error(...args);
console.info = (...args: unknown[]) => console.error(...args);

const ctx: ToolContext = {
  newsTable: process.env.NEWS_TABLE ?? "NewsbotData",
  stateTable: process.env.STATE_TABLE ?? "NewsbotState",
  channelId: process.env.TELEGRAM_CHANNEL_ID ?? "@acta_world_news",
};

let queue: Promise<void> = Promise.resolve();
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  queue = queue.then(async () => {
    let response;
    try {
      const request = JSON.parse(trimmed);
      response = await handleMcpRequest(request, ctx);
    } catch {
      response = { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } };
    }
    if (response) process.stdout.write(JSON.stringify(response) + "\n");
  });
});
