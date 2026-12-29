import type { MoaPolicySnapshot } from "@pi-desktop/shared";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MOA_POLICY,
  DEFAULT_MOA_SCORING_PROMPT,
  DEFAULT_MOA_TRIGGER_CRITERIA,
  MOA_POLICY_KEY,
  createMoaPolicyProvider,
  type MoaPolicyReader,
} from "./policy.js";

function snapshot(overrides: Partial<MoaPolicySnapshot> = {}): MoaPolicySnapshot {
  return {
    revision: 3,
    contentHash: "hash-3",
    content: "## Trigger criteria\nAsk when stuck.\n\n## Scoring prompt\nScore strictly.\n",
    publishedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function notFoundError(): Error {
  return Object.assign(new Error("no active policy"), { code: "NOT_FOUND" });
}

describe("moa policy provider", () => {
  it("returns the built-in default when no policy is published", async () => {
    const read = vi.fn<MoaPolicyReader>().mockResolvedValue(null);
    const provider = createMoaPolicyProvider({ read });

    const policy = await provider.get();

    expect(read).toHaveBeenCalledWith({ policyKey: MOA_POLICY_KEY });
    expect(policy).toBe(DEFAULT_MOA_POLICY);
    expect(policy.source).toBe("default");
    expect(policy.revision).toBeNull();
    expect(policy.triggerCriteria).toBe(DEFAULT_MOA_TRIGGER_CRITERIA);
    expect(policy.scoringPrompt).toBe(DEFAULT_MOA_SCORING_PROMPT);
  });

  it("treats a NOT_FOUND error from the reader as missing", async () => {
    const warn = vi.fn();
    const provider = createMoaPolicyProvider({
      read: async () => {
        throw notFoundError();
      },
      onWarn: warn,
    });

    expect(await provider.get()).toBe(DEFAULT_MOA_POLICY);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    [
      "host RPC wire error (numeric code + errorCode)",
      Object.assign(new Error("no active policy revision"), {
        code: 1007,
        errorCode: "NOT_FOUND",
        data: { errorCode: "NOT_FOUND" },
      }),
    ],
    [
      "host RPC error carrying the string code only in data.errorCode",
      Object.assign(new Error("no active policy revision"), {
        code: 1007,
        data: { errorCode: "NOT_FOUND" },
      }),
    ],
  ])("treats %s as missing without warning", async (_name, error) => {
    const warn = vi.fn();
    const provider = createMoaPolicyProvider({
      read: async () => {
        throw error;
      },
      onWarn: warn,
    });

    expect(await provider.get()).toBe(DEFAULT_MOA_POLICY);
    expect(warn).not.toHaveBeenCalled();
  });

  it("still warns on a numeric host RPC error that is not NOT_FOUND", async () => {
    const warn = vi.fn();
    const provider = createMoaPolicyProvider({
      read: async () => {
        throw Object.assign(new Error("database failure"), {
          code: 1000,
          errorCode: "DB_ERROR",
          data: { errorCode: "DB_ERROR" },
        });
      },
      onWarn: warn,
    });

    expect(await provider.get()).toBe(DEFAULT_MOA_POLICY);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("returns the active policy and parses its sections", async () => {
    const provider = createMoaPolicyProvider({ read: async () => snapshot() });

    const policy = await provider.get();

    expect(policy).toMatchObject({
      source: "active",
      revision: 3,
      contentHash: "hash-3",
      publishedAt: 1_700_000_000_000,
      triggerCriteria: "Ask when stuck.",
      scoringPrompt: "Score strictly.",
    });
  });

  it("falls back per section when the active content lacks one", async () => {
    const provider = createMoaPolicyProvider({
      read: async () => snapshot({ content: "## Trigger criteria\nOnly this.\n" }),
    });

    const policy = await provider.get();

    expect(policy.triggerCriteria).toBe("Only this.");
    expect(policy.scoringPrompt).toBe(DEFAULT_MOA_SCORING_PROMPT);
  });

  it("reuses the parsed policy while revision and hash are unchanged", async () => {
    const read = vi.fn<MoaPolicyReader>().mockImplementation(async () => snapshot());
    const provider = createMoaPolicyProvider({ read });

    const first = await provider.get();
    const second = await provider.get();

    expect(read).toHaveBeenCalledTimes(2);
    expect(second).toBe(first);
  });

  it("invalidates when the revision changes, including a rollback to a lower one", async () => {
    let current = snapshot({ revision: 3, contentHash: "h3" });
    const provider = createMoaPolicyProvider({ read: async () => current });

    const r3 = await provider.get();
    current = snapshot({ revision: 4, contentHash: "h4", content: "## Scoring prompt\nv4\n" });
    const r4 = await provider.get();
    current = snapshot({ revision: 2, contentHash: "h2", content: "## Scoring prompt\nv2\n" });
    const r2 = await provider.get();

    expect(r3.revision).toBe(3);
    expect(r4).toMatchObject({ revision: 4, scoringPrompt: "v4" });
    expect(r2).toMatchObject({ revision: 2, scoringPrompt: "v2" });
  });

  it("invalidates when the hash changes under the same revision", async () => {
    let current = snapshot({ contentHash: "a", content: "## Scoring prompt\nA\n" });
    const provider = createMoaPolicyProvider({ read: async () => current });

    await provider.get();
    current = snapshot({ contentHash: "b", content: "## Scoring prompt\nB\n" });

    expect((await provider.get()).scoringPrompt).toBe("B");
  });

  it("returns to the default when the active policy disappears", async () => {
    let current: MoaPolicySnapshot | null = snapshot();
    const provider = createMoaPolicyProvider({ read: async () => current });

    expect((await provider.get()).source).toBe("active");
    current = null;

    expect(await provider.get()).toBe(DEFAULT_MOA_POLICY);
  });

  it("serves the last known policy and warns when a later read fails", async () => {
    const warn = vi.fn();
    const read = vi
      .fn<MoaPolicyReader>()
      .mockResolvedValueOnce(snapshot())
      .mockRejectedValueOnce(new Error("rpc down"));
    const provider = createMoaPolicyProvider({ read, onWarn: warn });

    const first = await provider.get();
    const second = await provider.get();

    expect(second).toBe(first);
    expect(warn).toHaveBeenCalledWith("moa.policy.read_failed", {
      policyKey: MOA_POLICY_KEY,
      error: "rpc down",
    });
  });

  it("uses the default and warns when the first read fails", async () => {
    const warn = vi.fn();
    const provider = createMoaPolicyProvider({
      read: async () => {
        throw new Error("rpc down");
      },
      onWarn: warn,
    });

    expect(await provider.get()).toBe(DEFAULT_MOA_POLICY);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["non-positive revision", { revision: 0 }],
    ["fractional revision", { revision: 1.5 }],
    ["empty hash", { contentHash: "" }],
    ["blank content", { content: "  \n" }],
  ])("rejects an invalid snapshot (%s) and warns", async (_name, overrides) => {
    const warn = vi.fn();
    const provider = createMoaPolicyProvider({
      read: async () => snapshot(overrides),
      onWarn: warn,
    });

    expect(await provider.get()).toBe(DEFAULT_MOA_POLICY);
    expect(warn).toHaveBeenCalledWith("moa.policy.invalid_snapshot", { policyKey: MOA_POLICY_KEY });
  });

  it("shares one read between concurrent callers", async () => {
    let resolve!: (value: MoaPolicySnapshot) => void;
    const read = vi.fn<MoaPolicyReader>().mockReturnValue(
      new Promise<MoaPolicySnapshot>((r) => {
        resolve = r;
      }),
    );
    const provider = createMoaPolicyProvider({ read });

    const pending = [provider.get(), provider.get()];
    resolve(snapshot());
    const [a, b] = await Promise.all(pending);

    expect(read).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
  });

  it("reparses after invalidate()", async () => {
    const provider = createMoaPolicyProvider({ read: async () => snapshot() });

    const first = await provider.get();
    provider.invalidate();
    const second = await provider.get();

    expect(second).not.toBe(first);
    expect(second).toEqual(first);
  });

  it("passes a custom policy key to the reader", async () => {
    const read = vi.fn<MoaPolicyReader>().mockResolvedValue(null);
    await createMoaPolicyProvider({ read, policyKey: "custom" }).get();

    expect(read).toHaveBeenCalledWith({ policyKey: "custom" });
  });
});

describe("moa default scoring prompt", () => {
  it("treats candidate agreement as support, not independent proof", () => {
    expect(DEFAULT_MOA_SCORING_PROMPT).toContain(
      "Agreement across candidates is supporting signal, not independent proof; " +
        "disagreement is a reason to inspect the evidence, not to vote.",
    );
    expect(DEFAULT_MOA_POLICY.scoringPrompt).toBe(DEFAULT_MOA_SCORING_PROMPT);
  });
});
