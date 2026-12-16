import { describe, expect, it } from "vitest";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";

import { completeOneShot } from "./one-shot-complete.js";
import type { RuntimeProviderConfig } from "./provider-binding.js";

const provider: RuntimeProviderConfig = {
  id: "row-uuid",
  name: "Reference",
  vendorKey: "deepseek",
  baseUrl: "https://example.test/v1",
  modelId: "deepseek-chat",
  apiKey: "sk-test",
  apiStyle: "chat_completions",
  supportsReasoning: false,
  supportedThinkingLevels: ["off"],
};

function assistantOk(): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "ok" }],
    api: "openai-completions",
    provider: provider.id,
    model: provider.modelId,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

function doneStream(message: AssistantMessage) {
  const stream = createAssistantMessageEventStream();
  queueMicrotask(() => {
    stream.push({ type: "start", partial: message });
    stream.push({ type: "done", reason: "stop", message });
    stream.end(message);
  });
  return stream;
}

describe("completeOneShot reasoning options", () => {
  it("sends the requested reasoning level and output budget to the provider", async () => {
    const reasoningProvider: RuntimeProviderConfig = {
      ...provider,
      supportsReasoning: true,
      supportedThinkingLevels: ["off", "low", "medium", "high"],
    };
    let captured: SimpleStreamOptions | undefined;
    const stream = (_model: unknown, _context: unknown, options?: SimpleStreamOptions) => {
      captured = options;
      return doneStream(assistantOk());
    };
    await completeOneShot(
      reasoningProvider,
      { systemPrompt: "s", messages: [] },
      "high",
      { maxOutputTokens: 4096, stream },
    );
    expect(captured?.reasoning).toBe("high");
    expect(captured?.maxTokens).toBe(4096);
    await completeOneShot(
      reasoningProvider,
      { systemPrompt: "s", messages: [] },
      "off",
      { maxOutputTokens: 800, stream },
    );
    expect(captured?.reasoning).toBeUndefined();
    expect(captured?.maxTokens).toBe(800);
  });

  it("attaches the attempt usage to an empty completion error", async () => {
    let sawError: { errorCode?: string; data?: { usage?: unknown } } | undefined;
    try {
      await completeOneShot(
        provider,
        { systemPrompt: "s", messages: [] },
        "off",
        {
          maxOutputTokens: 800,
          stream: () => doneStream({ ...assistantOk(), content: [] }),
        },
      );
    } catch (error) {
      sawError = error as { errorCode?: string; data?: { usage?: unknown } };
    }
    expect(sawError?.errorCode).toBe("EMPTY_COMPLETION");
    expect(sawError?.data?.usage).toMatchObject({ inputTokens: 1, outputTokens: 1 });
  });
});

describe("completeOneShot idle watchdog", () => {
  it("watches each network attempt: a stalled attempt is retried and can recover", async () => {
    // The first attempt accepts the request but never emits an event or ends;
    // the retry stream's second attempt answers normally.
    let attempts = 0;
    const result = await completeOneShot(
      provider,
      { systemPrompt: "s", messages: [] },
      "off",
      {
        idleTimeoutMs: 20,
        stream: () => {
          attempts += 1;
          return attempts === 1 ? createAssistantMessageEventStream() : doneStream(assistantOk());
        },
      },
    );
    expect(result.text).toBe("ok");
    expect(attempts).toBe(2);
  }, 15_000);
});
