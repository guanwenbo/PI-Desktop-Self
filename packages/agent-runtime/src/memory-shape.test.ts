import { describe, expect, it } from "vitest";
import { shapeBytes, summarizeMessages } from "./memory-shape.js";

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