/**
 * Bounded accounting of what one session keeps in memory.
 *
 * The sidecar had no memory numbers at all, so a heap-limit crash could only be
 * reported, never explained. These figures are the explanation: how much of a
 * session's footprint is text, thinking, tool output and inlined images.
 *
 * The walk is deliberately bounded and never serializes a message: a diagnostic
 * must cost less than the thing it measures, and a session here can hold tens of
 * thousands of messages.
 */

import { Buffer } from "node:buffer";

export type MessageMemoryShape = {
  /** Messages walked (bounded by `limit`). */
  messages: number;
  /** Messages present, including those the walk skipped. */
  totalMessages: number;
  textBytes: number;
  thinkingBytes: number;
  toolResultBytes: number;
  /** Raw image bytes recovered from inlined base64 payloads. */
  imageBytes: number;
  /** Images inlined into the walked window. */
  images: number;
};

const EMPTY: MessageMemoryShape = {
  messages: 0,
  totalMessages: 0,
  textBytes: 0,
  thinkingBytes: 0,
  toolResultBytes: 0,
  imageBytes: 0,
  images: 0,
};

/** UTF-8 size of a string without copying it. */
function bytesOf(value: unknown): number {
  return typeof value === "string" && value.length > 0
    ? Buffer.byteLength(value, "utf8")
    : 0;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Base64 inflates raw bytes by 4/3; reporting the raw size keeps this figure
 * comparable to the image budget the request side charges.
 */
function inlineImageBytes(dataUrl: unknown): number {
  if (typeof dataUrl !== "string") return 0;
  const comma = dataUrl.indexOf(",");
  if (comma < 0 || !dataUrl.startsWith("data:image/")) return 0;
  return Math.floor(((dataUrl.length - comma - 1) * 3) / 4);
}

/**
 * Summarize the trailing window of `messages`.
 *
 * `limit` bounds the walk rather than the report: `totalMessages` still says how
 * many messages exist, so a session that is huge because of its length reads
 * differently from one that is huge because of a few enormous tool results.
 */
export function summarizeMessages(
  messages: readonly unknown[],
  limit = 2000,
): MessageMemoryShape {
  if (!Array.isArray(messages) || messages.length === 0) return { ...EMPTY };
  const start = Math.max(0, messages.length - Math.max(1, limit));
  const shape: MessageMemoryShape = {
    ...EMPTY,
    totalMessages: messages.length,
  };

  for (let index = start; index < messages.length; index += 1) {
    const message = record(messages[index]);
    if (!message) continue;
    shape.messages += 1;
    shape.textBytes += bytesOf(message.content);

    const thinking = message.thinking ?? message.reasoning;
    shape.thinkingBytes += bytesOf(thinking);

    const blocks = Array.isArray(message.blocks) ? message.blocks : [];
    for (const raw of blocks) {
      const block = record(raw);
      if (!block) continue;
      switch (block.type) {
        case "text":
          shape.textBytes += bytesOf(block.text);
          break;
        case "thinking":
        case "reasoning":
          shape.thinkingBytes += bytesOf(block.thinking ?? block.text);
          break;
        case "image": {
          const raw = inlineImageBytes(block.dataUrl ?? block.image ?? block.inlineData);
          if (raw > 0) {
            shape.images += 1;
            shape.imageBytes += raw;
          }
          break;
        }
        case "toolResult":
        case "tool_result":
          shape.toolResultBytes += bytesOf(block.content ?? block.text);
          break;
        default:
          break;
      }
      // Tool results also arrive as blocks with a nested content array.
      if (Array.isArray(block.content)) {
        shape.toolResultBytes += bytesOf(JSON.stringify(block.content));
      }
    }
  }
  return shape;
}

/** Total retained bytes this shape accounts for. */
export function shapeBytes(shape: MessageMemoryShape): number {
  return (
    shape.textBytes +
    shape.thinkingBytes +
    shape.toolResultBytes +
    shape.imageBytes
  );
}

/** Sessions smaller than this are not worth a row of their own. */
export const MEMORY_SHAPE_SESSION_FLOOR_BYTES = 1 * 1024 * 1024;
/** Rows per report; the point is which sessions dominate, not an inventory. */
export const MEMORY_SHAPE_TOP_SESSIONS = 5;
/** The heap is "under pressure" once it passes this share of its limit. */
export const MEMORY_SHAPE_HEAP_PRESSURE_RATIO = 0.75;

export type SessionMemoryShape = MessageMemoryShape & {
  id: string;
  /** Accounted bytes (text + thinking + tool results + images). */
  bytes: number;
};

/**
 * Rank the sessions a report should name, and account for every one of them.
 *
 * The totals cover all sessions rather than just the named rows: a session
 * under the floor still holds memory, and reporting only the ones over it made
 * a 1.3 GB sidecar read as empty. `accountedBytes` is what keeps that honest.
 */
export function rankSessionMemory(
  sessions: readonly SessionMemoryShape[],
  options: { floorBytes?: number; top?: number } = {},
): {
  top: SessionMemoryShape[];
  sessionCount: number;
  accountedBytes: number;
  accountedMessages: number;
} {
  const floorBytes = options.floorBytes ?? MEMORY_SHAPE_SESSION_FLOOR_BYTES;
  const top = options.top ?? MEMORY_SHAPE_TOP_SESSIONS;
  const sorted = [...sessions].sort((a, b) => b.bytes - a.bytes);
  return {
    top: sorted.filter((session) => session.bytes >= floorBytes).slice(0, top),
    sessionCount: sessions.length,
    accountedBytes: sessions.reduce((sum, session) => sum + session.bytes, 0),
    accountedMessages: sessions.reduce((sum, session) => sum + session.messages, 0),
  };
}

/** Used heap as a share of the heap limit, rounded to two decimals. */
export function heapUsedRatio(heapUsedBytes: number, heapLimitBytes: number): number {
  if (!Number.isFinite(heapLimitBytes) || heapLimitBytes <= 0) return 0;
  return Math.round((heapUsedBytes / heapLimitBytes) * 100) / 100;
}
