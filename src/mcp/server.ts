import { adminTools, isToolName, runTool, type ToolContext, type ToolName } from "../admin/tools.js";

export type JsonRpcRequest = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
};

export type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: string | number | null; result: unknown }
  | { jsonrpc: "2.0"; id: string | number | null; error: { code: number; message: string } };

export const PROTOCOL_VERSION = "2024-11-05";

export function listMcpTools() {
  return adminTools.map((t) => ({
    name: t.name,
    description: t.description ?? "",
    inputSchema: t.input_schema,
  }));
}

export type ToolRunner = (ctx: ToolContext, name: ToolName, input: unknown) => Promise<unknown>;

function error(id: string | number | null, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

export async function handleMcpRequest(
  request: JsonRpcRequest,
  ctx: ToolContext,
  runner: ToolRunner = runTool,
): Promise<JsonRpcResponse | null> {
  const id = request.id ?? null;
  if (request.jsonrpc !== "2.0" || typeof request.method !== "string") {
    return error(id, -32600, "Invalid Request");
  }
  // JSON-RPC notifications have no id and never get a response.
  if (request.id === undefined && request.method?.startsWith("notifications/")) {
    return null;
  }

  switch (request.method) {
    case "initialize":
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: (request.params?.protocolVersion as string) ?? PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "newsbot-mcp", version: "0.1.0" },
        },
      };

    case "notifications/initialized":
    case "notifications/cancelled":
      return null;

    case "ping":
      return { jsonrpc: "2.0", id, result: {} };

    case "tools/list":
      return { jsonrpc: "2.0", id, result: { tools: listMcpTools() } };

    case "tools/call": {
      const params = request.params ?? {};
      const name = params.name;
      const args = params.arguments ?? {};
      if (typeof name !== "string" || !isToolName(name)) {
        return error(id, -32602, `Unknown tool: ${String(name)}`);
      }
      try {
        const result = await runner(ctx, name, args);
        return {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: JSON.stringify(result) }] },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (err instanceof Error && err.name === "ZodError") {
          return error(id, -32602, `Invalid arguments: ${message}`);
        }
        if (message.startsWith("Error:")) {
          return error(id, -32602, message);
        }
        return error(id, -32000, `Tool failed: ${message}`);
      }
    }

    default:
      return error(id, -32601, `Method not found: ${request.method}`);
  }
}
