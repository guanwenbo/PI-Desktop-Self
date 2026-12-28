import { describe, expect, it } from "vitest";
import {
  heapUsedRatio,
  MEMORY_SHAPE_HEAP_PRESSURE_RATIO,
  rankSessionMemory,
  shapeBytes,
  summarizeMessages,
  type SessionMemoryShape,
} from "./memory-shape.js";

const png = `data:image/png;base64,${"A".repeat(400)}`;

describe("summarizeMessages", () => {
  it("splits a session's footprint by kind", () => {
    const shape = summarizeMessages([
      { role: "user", content: "read the file" },
      {
        role: "assistant",
        content: "ok",
        thinking: "considering",
        blocks: [
          { type: "text", text: "ok" },
          { type: "thinking", thinking: "considering" },
          { type: "image", dataUrl: png },
        ],
      },
      { role: "tool", blocks: [{ type: "toolResult", content: "x".repeat(100) }] },
    ]);
    expect(shape.messages).toBe(3);
    expect(shape.totalMessages).toBe(3);
    expect(shape.textBytes).toBeGreaterThan(0);
    expect(shape.thinkingBytes).toBeGreaterThan(0);
    expect(shape.toolResultBytes).toBeGreaterThanOrEqual(100);
    expect(shape.images).toBe(1);
    // Base64 decodes back to raw bytes: 400 chars → 300 bytes.
    expect(shape.imageBytes).toBe(300);
  });

  it("reports the true length even when the walk is bounded", () => {
    const messages = Array.from({ length: 50 }, (_, index) => ({
      role: "user",
      content: `message ${index}`,
    }));
    const shape = summarizeMessages(messages, 10);
    expect(shape.totalMessages).toBe(50);
    expect(shape.messages).toBe(10);
  });

  it("ignores anything that is not an inline image", () => {
    const shape = summarizeMessages([
      { role: "assistant", blocks: [{ type: "image", dataUrl: "attachments/pasted.png" }] },
      { role: "assistant", blocks: [{ type: "text", text: "no image here" }] },
    ]);
    expect(shape.images).toBe(0);
    expect(shape.imageBytes).toBe(0);
  });

  it("counts nested tool result content that arrives as blocks", () => {
    const withBlocks = summarizeMessages([
      { role: "tool", blocks: [{ type: "toolResult", content: [{ type: "text", text: "a".repeat(64) }] }] },
    ]);
    expect(withBlocks.toolResultBytes).toBeGreaterThanOrEqual(64);
  });

  it("treats a missing or empty history as empty", () => {
    expect(summarizeMessages([]).totalMessages).toBe(0);
    expect(shapeBytes(summarizeMessages([]))).toBe(0);
    expect(summarizeMessages(undefined as unknown as unknown[]).totalMessages).toBe(0);
  });
});

describe("shapeBytes", () => {
  it("sums every accounted bucket", () => {
    expect(
      shapeBytes({
        messages: 1,
        totalMessages: 1,
        textBytes: 10,
        thinkingBytes: 20,
        toolResultBytes: 30,
        imageBytes: 40,
        images: 1,
      }),
    ).toBe(100);
  });
});
function session(id: string, bytes: number, messages = 1): SessionMemoryShape {
  return {
    id,
    bytes,
    messages,
    totalMessages: messages,
    textBytes: bytes,
    thinkingBytes: 0,
    toolResultBytes: 0,
    imageBytes: 0,
    images: 0,
  };
}

describe("rankSessionMemory", () => {
  it("names only sessions over the floor but accounts for every one of them", () => {
    const ranked = rankSessionMemory(
      [session("big", 9 * 1024 * 1024, 200), session("small", 300 * 1024, 5), session("mid", 2 * 1024 * 1024, 30)],
      { floorBytes: 1024 * 1024, top: 5 },
    );
    expect(ranked.top.map((entry) => entry.id)).toEqual(["big", "mid"]);
    expect(ranked.sessionCount).toBe(3);
    // The sub-floor session still holds memory: the total says so.
    expect(ranked.accountedBytes).toBe(9 * 1024 * 1024 + 300 * 1024 + 2 * 1024 * 1024);
    expect(ranked.accountedMessages).toBe(235);
  });

  it("caps the named rows but keeps the totals", () => {
    const sessions = Array.from({ length: 8 }, (_, index) => session(`s${index}`, (index + 1) * 1024 * 1024));
    const ranked = rankSessionMemory(sessions, { floorBytes: 0, top: 3 });
    expect(ranked.top).toHaveLength(3);
    expect(ranked.top[0].id).toBe("s7");
    expect(ranked.sessionCount).toBe(8);
    expect(ranked.accountedBytes).toBe((1 + 2 + 3 + 4 + 5 + 6 + 7 + 8) * 1024 * 1024);
  });

  it("is empty but still reports zero rather than nothing", () => {
    const ranked = rankSessionMemory([]);
    expect(ranked.top).toEqual([]);
    expect(ranked.sessionCount).toBe(0);
    expect(ranked.accountedBytes).toBe(0);
  });
});

describe("heapUsedRatio", () => {
  it("reports the share of the ceiling, rounded", () => {
    expect(heapUsedRatio(1024 * 1024 * 1024, 4 * 1024 * 1024 * 1024)).toBe(0.25);
    expect(heapUsedRatio(3 * 1024 * 1024 * 1024, 4 * 1024 * 1024 * 1024)).toBe(0.75);
  });

  it("treats a missing limit as no pressure instead of dividing by zero", () => {
    expect(heapUsedRatio(1024, 0)).toBe(0);
    expect(heapUsedRatio(1024, Number.NaN)).toBe(0);
  });

  it("marks pressure at three quarters of the ceiling", () => {
    const limit = 4 * 1024 * 1024 * 1024;
    expect(heapUsedRatio(limit * 0.74, limit) >= MEMORY_SHAPE_HEAP_PRESSURE_RATIO).toBe(false);
    expect(heapUsedRatio(limit * 0.76, limit) >= MEMORY_SHAPE_HEAP_PRESSURE_RATIO).toBe(true);
  });
});
