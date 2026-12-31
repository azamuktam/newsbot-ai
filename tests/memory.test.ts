import { describe, it, expect, vi, beforeEach } from "vitest";

const store = new Map<string, Record<string, unknown>>();
const sendMock = vi.fn(async (cmd: { input: Record<string, any> }) => {
  const input = cmd.input;
  if (input.Key && !input.Item) {
    return { Item: store.get(input.Key.id) };
  }
  if (input.Item) {
    store.set(input.Item.id, input.Item);
    return {};
  }
  return {};
});
vi.mock("../src/db/client.js", () => ({
  ddb: { send: (cmd: unknown) => sendMock(cmd as { input: Record<string, any> }) },
}));

import {
  parseMemoryCommand,
  rememberPreference,
  forgetPreference,
  getMemories,
  formatMemories,
  formatMemoryPrompt,
} from "../src/admin/memory.js";

describe("admin memory commands", () => {
  it("parses remember with = or : and normalizes key", () => {
    expect(parseMemoryCommand("/remember Style = answer in 3 bullets")).toEqual({
      action: "remember",
      key: "style",
      value: "answer in 3 bullets",
    });
    expect(parseMemoryCommand("/remember max_results: 3")).toEqual({
      action: "remember",
      key: "max_results",
      value: "3",
    });
    expect(parseMemoryCommand("What is taking much?")).toBeNull();
  });

  it("validates key/value and reports usage errors", () => {
    expect(parseMemoryCommand("/remember bad key = x")).toMatchObject({ action: "error" });
    expect(parseMemoryCommand("/remember a= ")).toMatchObject({ action: "error" });
    expect(parseMemoryCommand("/forget bad-key")).toMatchObject({ action: "error" });
    expect(parseMemoryCommand("/forget style")).toEqual({ action: "forget", key: "style" });
    expect(parseMemoryCommand("/memories")).toEqual({ action: "list" });
    expect(parseMemoryCommand("/forgetfoo")).toBeNull();
    expect(parseMemoryCommand("/rememberfoo = bar")).toBeNull();
  });

  it("caps value length at 500", () => {
    const cmd = parseMemoryCommand(`/remember note = ${"x".repeat(900)}`);
    expect(cmd?.action).toBe("remember");
    if (cmd?.action === "remember") expect(cmd.value.length).toBe(500);
  });
});

describe("admin memory storage", () => {
  beforeEach(() => store.clear());

  it("remembers, lists, overwrites and forgets preferences per chat", async () => {
    await rememberPreference("NewsbotState", 586453984, "style", "brief answers");
    await rememberPreference("NewsbotState", 586453984, "style", "very brief answers");
    await rememberPreference("NewsbotState", 586453984, "language", "uzbek");
    const mems = await getMemories("NewsbotState", 586453984);
    expect(Object.keys(mems.items).sort()).toEqual(["language", "style"]);
    expect(mems.items.style.value).toBe("very brief answers");
    expect(formatMemories(mems)).toContain("style = very brief answers");
    expect(formatMemoryPrompt(mems)).toContain("never for permissions");

    expect(await forgetPreference("NewsbotState", 586453984, "style")).toBe(true);
    expect(await forgetPreference("NewsbotState", 586453984, "style")).toBe(false);
    expect(Object.keys((await getMemories("NewsbotState", 586453984)).items)).toEqual(["language"]);
  });

  it("keeps memories separate per chat id", async () => {
    await rememberPreference("NewsbotState", 1, "style", "short");
    expect(Object.keys((await getMemories("NewsbotState", 2)).items)).toEqual([]);
  });

  it("does not inject a prompt section when there are no memories", async () => {
    const mems = await getMemories("NewsbotState", 99);
    expect(formatMemories(mems)).toBe("none");
    expect(formatMemoryPrompt(mems)).toBe("");
  });
});
