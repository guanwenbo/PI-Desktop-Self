import { describe, expect, it, vi } from "vitest";
import { REQUEST_IMAGE_BUDGET_BYTES } from "@pi-desktop/shared";
import { captureProviderResponse } from "./provider-retry.js";
import {
  MAX_PROVIDER_REQUEST_BYTES,
  RequestBodyTooLargeError,
  serializedBodyBytes,
  withRequestBodyLimit,
} from "./request-body-limit.js";

function countingFetch(seen: number[]) {
  return vi.fn(async (_input: unknown, init?: { body?: unknown }) => {
    seen.push(serializedBodyBytes(init?.body) ?? 0);
    return new Response("{}", { status: 200 });
  });
}

describe("serializedBodyBytes", () => {
  it("measures every body shape the transport accepts", () => {
    expect(serializedBodyBytes("abcd")).toBe(4);
    // UTF-8 byte length, not the character count.
    expect(serializedBodyBytes("中文")).toBe(6);
    expect(serializedBodyBytes(new Uint8Array(7))).toBe(7);
    expect(serializedBodyBytes(new ArrayBuffer(9))).toBe(9);
    expect(serializedBodyBytes(new Blob(["abc"]))).toBe(3);
  });

  it("reports nothing for a body it cannot measure", () => {
    expect(serializedBodyBytes(undefined)).toBeUndefined();
    expect(serializedBodyBytes({ json: true })).toBeUndefined();
  });
});

describe("withRequestBodyLimit", () => {
  it("refuses an oversized body before dispatch", async () => {
    const seen: number[] = [];
    const guarded = withRequestBodyLimit(countingFetch(seen) as never);
    const body = "x".repeat(MAX_PROVIDER_REQUEST_BYTES + 1);

    await expect(
      guarded("https://provider.test/chat", { method: "POST", body }),
    ).rejects.toBeInstanceOf(RequestBodyTooLargeError);
    // The point of the gate: the bytes never leave the process.
    expect(seen).toEqual([]);
  });

  it("carries sizes only, never the body", async () => {
    const guarded = withRequestBodyLimit(countingFetch([]) as never);
    const body = "s".repeat(MAX_PROVIDER_REQUEST_BYTES + 5);

    let failure: unknown;
    try {
      await guarded("https://provider.test/chat", { body });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(RequestBodyTooLargeError);
    const tooLarge = failure as RequestBodyTooLargeError;
    expect(tooLarge.requestBytes).toBe(MAX_PROVIDER_REQUEST_BYTES + 5);
    expect(tooLarge.limitBytes).toBe(MAX_PROVIDER_REQUEST_BYTES);
    const serialized = JSON.stringify({
      message: tooLarge.message,
      requestBytes: tooLarge.requestBytes,
      limitBytes: tooLarge.limitBytes,
    });
    expect(serialized).not.toContain("ssssss");
  });

  it("dispatches a body at the ceiling unchanged", async () => {
    const seen: number[] = [];
    const guarded = withRequestBodyLimit(countingFetch(seen) as never);
    const body = "x".repeat(MAX_PROVIDER_REQUEST_BYTES);

    await guarded("https://provider.test/chat", { body });
    expect(seen).toEqual([MAX_PROVIDER_REQUEST_BYTES]);
  });

  it("dispatches a body whose size cannot be measured", async () => {
    const seen: number[] = [];
    const guarded = withRequestBodyLimit(countingFetch(seen) as never);

    await guarded("https://provider.test/chat", { method: "POST" });
    expect(seen).toEqual([0]);
  });

  it("never records a policy refusal as a transport failure", async () => {
    // Composition contract: the gate wraps *outside* the response capture, so a
    // refused body cannot feed the per-origin dispatcher-rebuild counter.
    const captured: unknown[] = [];
    const capture = captureProviderResponse(undefined, (response, bytes, failure) => {
      captured.push([response, bytes, failure]);
    });
    const guarded = withRequestBodyLimit(capture);
    const body = "x".repeat(MAX_PROVIDER_REQUEST_BYTES + 1);

    await expect(guarded("https://provider.test/chat", { body })).rejects.toBeInstanceOf(
      RequestBodyTooLargeError,
    );
    expect(captured).toEqual([]);
  });
});

describe("request byte budgets", () => {
  it("keeps the image budget inside the request ceiling after base64 expansion", () => {
    // Base64 grows raw bytes by 4/3, and the rest of the body — text, tool
    // schemas, envelope — has to fit in what the image budget leaves. Raising
    // either constant without the other breaks this contract.
    const base64ImageBytes = Math.ceil(REQUEST_IMAGE_BUDGET_BYTES / 3) * 4;
    const textAndSchemaAllowance = 2 * 1024 * 1024;
    expect(base64ImageBytes + textAndSchemaAllowance).toBeLessThanOrEqual(
      MAX_PROVIDER_REQUEST_BYTES,
    );
  });
});