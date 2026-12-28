import { describe, it, expect, vi } from "vitest";
vi.mock("../src/db/client.js", () => ({ ddb: { send: vi.fn().mockResolvedValue({ Items: [] }) } }));
import { handleMcpRequest, listMcpTools } from "../src/mcp/server.js";
import type { ToolContext } from "../src/admin/tools.js";

const ctx: ToolContext = { newsTable: "NewsbotData", stateTable: "NewsbotState", channelId: "@acta_world_news" };

describe("MCP server (read-only)", () => {
  it("exposes only the read/admin tools in tools/list", () => {
    const tools = listMcpTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "get_article",
      "get_channel_state",
      "list_articles",
      "search_articles",
      "semantic_search",
      "usage_report",
    ]);
    for (const t of tools) expect(t.inputSchema).toBeTruthy();
  });

  it("handles initialize with protocol version and server info", async () => {
    const res = await handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, ctx);
    expect(res).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "newsbot-mcp" } },
    });
  });

  it("returns null for any notification (no id)", async () => {
    expect(await handleMcpRequest({ jsonrpc: "2.0", method: "notifications/initialized" }, ctx)).toBeNull();
    expect(await handleMcpRequest({ jsonrpc: "2.0", method: "notifications/progress" }, ctx)).toBeNull();
  });

  it("rejects unknown methods with -32601 and unknown tools with -32602", async () => {
    const badMethod = await handleMcpRequest({ jsonrpc: "2.0", id: 2, method: "ping/pong" }, ctx);
    expect(badMethod).toMatchObject({ id: 2, error: { code: -32601 } });
    const badTool = await handleMcpRequest(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "delete_article", arguments: {} } },
      ctx,
    );
    expect(badTool).toMatchObject({ id: 3, error: { code: -32602 } });
    expect(JSON.stringify(badTool)).toContain("Unknown tool");
  });

  it("runs a tool and returns MCP content blocks", async () => {
    const runner = vi.fn().mockResolvedValue({ count: 1, articles: [{ slug: "aaaaaaaaaaaa" }] });
    const res = await handleMcpRequest(
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get_article", arguments: { slug: "aaaaaaaaaaaa" } } },
      ctx,
      runner,
    );
    expect(runner).toHaveBeenCalledWith(ctx, "get_article", { slug: "aaaaaaaaaaaa" });
    expect(res).toMatchObject({ id: 4, result: { content: [{ type: "text" }] } });
    expect(JSON.parse((res as any).result.content[0].text)).toEqual({ count: 1, articles: [{ slug: "aaaaaaaaaaaa" }] });
  });

  it("maps tool errors to -32000", async () => {
    const runner = vi.fn().mockRejectedValue(new Error("boom"));
    const res = await handleMcpRequest(
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "get_article", arguments: { slug: "x" } } },
      ctx,
      runner,
    );
    expect(res).toMatchObject({ id: 5, error: { code: -32000 } });
  });

  it("validates real tool arguments before running (bad args -> -32602)", async () => {
    const res = await handleMcpRequest(
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "get_article", arguments: {} } },
      ctx,
    );
    expect(res).toMatchObject({ id: 6, error: { code: -32602 } });
  });
});
