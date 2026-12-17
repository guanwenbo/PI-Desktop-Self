import { describe, expect, it } from "vitest";

import type { MoaCandidate, MoaScoredCandidate } from "@pi-desktop/shared";

import {
  MOA_DEFAULT_MAX_KEPT,
  MOA_INJECTION_INSTRUCTIONS,
  MOA_SCORING_OUTPUT_SHAPE,
  MOA_SCORE_REASON_MAX_LENGTH,
  buildMoaInjection,
  buildMoaScoringPrompt,
  isScoreableMoaCandidate,
  moaCompositeScore,
  parseMoaScoringOutput,
  rankMoaCandidates,
  type MoaScoreEntry,
} from "./scoring.js";

function candidate(overrides: Partial<MoaCandidate> & { routeId: string }): MoaCandidate {
  return {
    providerId: "prov",
    modelId: `model-${overrides.routeId}`,
    status: "ok",
    summary: `proposal from ${overrides.routeId}`,
    latencyMs: 25,
    attempts: 1,
    ...overrides,
  };
}

function entry(
  routeId: string,
  executionScore: number,
  proposalScore: number,
): MoaScoreEntry {
  return { routeId, executionScore, proposalScore };
}

function keptList(...score: Array<[string, number, number]>): MoaScoredCandidate[] {
  return score.map(([routeId, executionScore, proposalScore], index) => ({
    routeId,
    executionScore,
    proposalScore,
    kept: true,
    rank: index + 1,
    candidate: candidate({ routeId }),
  }));
}

describe("MoA candidate eligibility", () => {
  it("accepts only ok candidates with a non-empty summary", () => {
    expect(isScoreableMoaCandidate(candidate({ routeId: "ok" }))).toBe(true);
    expect(isScoreableMoaCandidate(candidate({ routeId: "failed", status: "failed" }))).toBe(false);
    expect(isScoreableMoaCandidate(candidate({ routeId: "timeout", status: "timeout" }))).toBe(false);
    expect(isScoreableMoaCandidate(candidate({ routeId: "aborted", status: "aborted" }))).toBe(false);
    expect(isScoreableMoaCandidate(candidate({ routeId: "no-summary", summary: undefined }))).toBe(false);
    expect(isScoreableMoaCandidate(candidate({ routeId: "blank", summary: "   \n " }))).toBe(false);
  });
});

describe("buildMoaScoringPrompt", () => {
  it("includes the goal, recent execution record and every scoreable candidate", () => {
    const prompt = buildMoaScoringPrompt({
      goal: "Ship the scoring module with tests",
      recentActivity: "Ran the existing moa tests; all green.",
      candidates: [
        candidate({ routeId: "r1", summary: "Split parser and ranker" }),
        candidate({ routeId: "r2", summary: "Keep one function" }),
        candidate({ routeId: "r3", status: "failed", summary: undefined }),
        candidate({ routeId: "r4", summary: "  " }),
      ],
    });

    expect(prompt).toContain("Ship the scoring module with tests");
    expect(prompt).toContain("Ran the existing moa tests; all green.");
    expect(prompt).toContain("routeId: r1");
    expect(prompt).toContain("model: prov/model-r1");
    expect(prompt).toContain("Split parser and ranker");
    expect(prompt).toContain("routeId: r2");
    expect(prompt).toContain("Keep one function");
    expect(prompt).not.toContain("routeId: r3");
    expect(prompt).not.toContain("routeId: r4");
  });

  it("asks for executionScore, proposalScore, a short reason and a JSON-parseable shape", () => {
    const prompt = buildMoaScoringPrompt({
      goal: "g",
      recentActivity: "a",
      candidates: [candidate({ routeId: "r1" })],
    });

    expect(prompt).toContain("executionScore");
    expect(prompt).toContain("proposalScore");
    expect(prompt).toContain("reason");
    expect(prompt).toContain(MOA_SCORING_OUTPUT_SHAPE);
    expect(JSON.parse(MOA_SCORING_OUTPUT_SHAPE)).toMatchObject({
      scores: [{ routeId: "<routeId>", executionScore: 0, proposalScore: 0, reason: "<short reason>" }],
    });
    expect(prompt).toContain("exactly one entry for every candidate");
  });

  it("embeds scoring guidance only when provided", () => {
    const withGuidance = buildMoaScoringPrompt({
      goal: "g",
      recentActivity: "a",
      candidates: [],
      scoringGuidance: "Penalize proposals without concrete steps.",
    });
    const withoutGuidance = buildMoaScoringPrompt({ goal: "g", recentActivity: "a", candidates: [] });

    expect(withGuidance).toContain("## Scoring guidance");
    expect(withGuidance).toContain("Penalize proposals without concrete steps.");
    expect(withoutGuidance).not.toContain("## Scoring guidance");
  });

  it("renders placeholders when goal, activity or candidates are empty", () => {
    const prompt = buildMoaScoringPrompt({ goal: "  ", recentActivity: "", candidates: [] });

    expect(prompt).toContain("(no goal provided)");
    expect(prompt).toContain("(no recent activity recorded)");
    expect(prompt).toContain("(no scoreable candidates)");
    expect(prompt).toContain(MOA_SCORING_OUTPUT_SHAPE);
  });
});

describe("parseMoaScoringOutput", () => {
  const candidates = [
    candidate({ routeId: "r1" }),
    candidate({ routeId: "r2" }),
    candidate({ routeId: "r3" }),
    candidate({ routeId: "failed", status: "failed" }),
  ];

  it("parses the documented object shape and keeps the reason", () => {
    const result = parseMoaScoringOutput(
      JSON.stringify({
        scores: [
          { routeId: "r1", executionScore: 0.5, proposalScore: 0.7, reason: " Concrete and safe. " },
          { routeId: "r2", executionScore: 0.9, proposalScore: 0.8, reason: "Strong." },
        ],
      }),
      candidates,
    );

    expect(result).toEqual({
      ok: true,
      entries: [
        { routeId: "r1", executionScore: 0.5, proposalScore: 0.7, reason: "Concrete and safe." },
        { routeId: "r2", executionScore: 0.9, proposalScore: 0.8, reason: "Strong." },
      ],
      ignoredCount: 0,
      unscoredRouteIds: ["r3"],
    });
  });

  it("tolerates markdown fences and surrounding prose", () => {
    const raw = [
      "Here are my scores:",
      "```json",
      JSON.stringify({ scores: [{ routeId: "r1", executionScore: 0.8, proposalScore: 0.9, reason: "ok" }] }),
      "```",
      "Let me know if you need more detail.",
    ].join("\n");

    const result = parseMoaScoringOutput(raw, candidates);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.entries).toHaveLength(1);
      expect(result.entries[0]?.routeId).toBe("r1");
    }
  });

  it("accepts a top-level array, a routeId-keyed map and a single entry object", () => {
    const arrayForm = parseMoaScoringOutput(
      '[{"routeId":"r1","executionScore":0.6,"proposalScore":0.8,"reason":"fine"}]',
      candidates,
    );
    const mapForm = parseMoaScoringOutput(
      JSON.stringify({
        scores: {
          r1: { executionScore: 0.6, proposalScore: 0.8, reason: "fine" },
          r2: { executionScore: 0.2, proposalScore: 0.1 },
        },
      }),
      candidates,
    );
    const singleForm = parseMoaScoringOutput(
      JSON.stringify({ routeId: "r1", executionScore: 0.6, proposalScore: 0.8 }),
      candidates,
    );

    expect(arrayForm.ok).toBe(true);
    expect(mapForm.ok).toBe(true);
    if (mapForm.ok) {
      expect(mapForm.entries.map((item) => item.routeId)).toEqual(["r1", "r2"]);
      expect(mapForm.entries[1]).toEqual({ routeId: "r2", executionScore: 0.2, proposalScore: 0.1 });
    }
    expect(singleForm.ok).toBe(true);
  });

  it("keeps scores when the reason is missing and truncates an over-long reason", () => {
    const longReason = "x".repeat(MOA_SCORE_REASON_MAX_LENGTH + 50);
    const result = parseMoaScoringOutput(
      JSON.stringify({
        scores: [
          { routeId: "r1", executionScore: 0.7, proposalScore: 0.8 },
          { routeId: "r2", executionScore: 0.7, proposalScore: 0.8, reason: longReason },
          { routeId: "r3", executionScore: 0.7, proposalScore: 0.8, reason: 42 },
        ],
      }),
      candidates,
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.entries[0]).not.toHaveProperty("reason");
      expect(result.entries[1]?.reason).toHaveLength(MOA_SCORE_REASON_MAX_LENGTH);
      expect(result.entries[2]).not.toHaveProperty("reason");
      expect(result.ignoredCount).toBe(0);
    }
  });

  it("ignores malformed, unknown, non-scoreable and duplicate entries", () => {
    const result = parseMoaScoringOutput(
      JSON.stringify({
        scores: [
          "not an object",
          { executionScore: 0.9, proposalScore: 0.9 },
          { routeId: "  ", executionScore: 0.9, proposalScore: 0.9 },
          { routeId: "unknown", executionScore: 0.9, proposalScore: 0.9 },
          { routeId: "failed", executionScore: 0.9, proposalScore: 0.9 },
          { routeId: "r1", executionScore: 1.1, proposalScore: 0.9 },
          { routeId: "r1", executionScore: 0.4, proposalScore: -0.1 },
          { routeId: "r1", executionScore: "0.9", proposalScore: 0.9 },
          { routeId: "r1", proposalScore: 0.9 },
          { routeId: "r2", executionScore: 0.6, proposalScore: 0.8, reason: "first wins" },
          { routeId: "r2", executionScore: 0.1, proposalScore: 0.1, reason: "duplicate" },
        ],
      }),
      candidates,
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.entries).toEqual([
        { routeId: "r2", executionScore: 0.6, proposalScore: 0.8, reason: "first wins" },
      ]);
      expect(result.ignoredCount).toBe(10);
      expect(result.unscoredRouteIds).toEqual(["r1", "r3"]);
    }
  });

  it("degrades safely when the reply is not JSON", () => {
    expect(parseMoaScoringOutput("I think r1 is great!", candidates)).toEqual({
      ok: false,
      reason: "invalid_json",
      ignoredCount: 0,
    });
    expect(parseMoaScoringOutput("", candidates)).toEqual({
      ok: false,
      reason: "invalid_json",
      ignoredCount: 0,
    });
    expect(parseMoaScoringOutput('{"note":"no scores here"}', candidates)).toEqual({
      ok: false,
      reason: "invalid_json",
      ignoredCount: 0,
    });
    expect(parseMoaScoringOutput('{"scores":[', candidates)).toEqual({
      ok: false,
      reason: "invalid_json",
      ignoredCount: 0,
    });
  });

  it("degrades safely when no entry survives validation", () => {
    expect(parseMoaScoringOutput('{"scores":[]}', candidates)).toEqual({
      ok: false,
      reason: "no_valid_entries",
      ignoredCount: 0,
    });
    expect(
      parseMoaScoringOutput(
        JSON.stringify({ scores: [{ routeId: "r1", executionScore: 2, proposalScore: 0.8 }] }),
        candidates,
      ),
    ).toEqual({ ok: false, reason: "no_valid_entries", ignoredCount: 1 });
    expect(
      parseMoaScoringOutput(
        JSON.stringify({ scores: [{ routeId: "r1", executionScore: 0.8, proposalScore: 0.8 }] }),
        [],
      ),
    ).toEqual({ ok: false, reason: "no_valid_entries", ignoredCount: 1 });
  });

  it("finds a JSON payload nested inside prose with braces", () => {
    const result = parseMoaScoringOutput(
      'Result {see below}: {"scores":[{"routeId":"r1","executionScore":0.5,"proposalScore":0.7,"reason":"ok"}]} done {end}',
      candidates,
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.entries).toHaveLength(1);
  });
});

describe("rankMoaCandidates thresholds", () => {
  const candidates = [
    candidate({ routeId: "exact" }),
    candidate({ routeId: "just-below-exec" }),
    candidate({ routeId: "just-below-proposal" }),
    candidate({ routeId: "above" }),
  ];
  const entries = [
    entry("exact", 0.5, 0.7),
    entry("just-below-exec", 0.4999, 0.9),
    entry("just-below-proposal", 0.9, 0.6999),
    entry("above", 0.9, 0.9),
  ];

  it("keeps boundary values (>= 0.5 and >= 0.7 by default)", () => {
    const result = rankMoaCandidates(candidates, entries);
    const byRoute = new Map(result.scored.map((item) => [item.routeId, item]));

    expect(byRoute.get("exact")?.kept).toBe(true);
    expect(byRoute.get("above")?.kept).toBe(true);
    expect(byRoute.get("just-below-exec")?.kept).toBe(false);
    expect(byRoute.get("just-below-proposal")?.kept).toBe(false);
    expect(result.kept.map((item) => item.routeId)).toEqual(["above", "exact"]);
  });

  it("honours custom thresholds from settings", () => {
    const result = rankMoaCandidates(candidates, entries, {
      thresholds: { executionScoreThreshold: 0.9, proposalScoreThreshold: 0.9 },
    });
    expect(result.kept.map((item) => item.routeId)).toEqual(["above"]);
  });

  it("treats non-finite thresholds as absent", () => {
    const result = rankMoaCandidates(candidates, entries, {
      thresholds: {
        executionScoreThreshold: Number.NaN,
        proposalScoreThreshold: Number.POSITIVE_INFINITY,
      },
    });
    expect(result.kept.map((item) => item.routeId)).toEqual(["above", "exact"]);
  });
});

describe("rankMoaCandidates ordering and caps", () => {
  it("orders by composite score descending, then executionScore, proposalScore, routeId", () => {
    const candidates = [
      candidate({ routeId: "d-lower" }),
      candidate({ routeId: "c-route-b" }),
      candidate({ routeId: "c-route-a" }),
      candidate({ routeId: "b-more-proposal" }),
      candidate({ routeId: "b-more-exec" }),
      candidate({ routeId: "a-best" }),
    ];
    const entries = [
      entry("d-lower", 0.6, 0.7),
      entry("c-route-b", 0.8, 0.8),
      entry("c-route-a", 0.8, 0.8),
      entry("b-more-proposal", 0.7, 0.9),
      entry("b-more-exec", 0.9, 0.7),
      entry("a-best", 1, 0.9),
    ];

    const result = rankMoaCandidates(candidates, entries, { maxKept: 6 });

    expect(result.scored.map((item) => item.routeId)).toEqual([
      "a-best",
      "b-more-exec",
      "c-route-a",
      "c-route-b",
      "b-more-proposal",
      "d-lower",
    ]);

    expect(result.kept.map((item) => item.rank)).toEqual([1, 2, 3, 4, 5, 6]);
  });
  it("is deterministic regardless of candidate and entry input order", () => {
    const base = [
      candidate({ routeId: "r3" }),
      candidate({ routeId: "r1" }),
      candidate({ routeId: "r2" }),
    ];
    const scores = [entry("r1", 0.8, 0.8), entry("r2", 0.8, 0.8), entry("r3", 0.9, 0.9)];

    const forward = rankMoaCandidates(base, scores);
    const reversed = rankMoaCandidates([...base].reverse(), [...scores].reverse());

    const snapshot = (decision: typeof forward) =>
      decision.scored.map((item) => [item.routeId, item.kept, item.rank ?? null]);
    expect(snapshot(reversed)).toEqual(snapshot(forward));
    expect(forward.kept.map((item) => item.routeId)).toEqual(["r3", "r1", "r2"]);
  });

  it("caps kept candidates at maxKept (default 3) and drops the rest without a rank", () => {
    expect(MOA_DEFAULT_MAX_KEPT).toBe(3);
    const candidates = ["r1", "r2", "r3", "r4", "r5"].map((routeId) => candidate({ routeId }));
    const entries = [
      entry("r1", 0.95, 0.95),
      entry("r2", 0.9, 0.9),
      entry("r3", 0.5, 0.7),
      entry("r4", 0.5, 0.71),
      entry("r5", 0.6, 0.75),
    ];

    const result = rankMoaCandidates(candidates, entries);

    expect(result.kept.map((item) => [item.routeId, item.rank])).toEqual([
      ["r1", 1],
      ["r2", 2],
      ["r5", 3],
    ]);
    const dropped = result.scored.find((item) => item.routeId === "r4");
    expect(dropped?.kept).toBe(false);
    expect(dropped?.rank).toBeUndefined();
    expect(dropped && Object.hasOwn(dropped, "rank")).toBe(false);
    expect(result.scored).toHaveLength(5);
  });

  it("honours an explicit maxKept of 0", () => {
    const result = rankMoaCandidates([candidate({ routeId: "r1" })], [entry("r1", 1, 1)], {
      maxKept: 0,
    });
    expect(result.kept).toEqual([]);
    expect(result.scored).toHaveLength(1);
    expect(result.scored[0]?.kept).toBe(false);
  });

  it("ignores entries for non-scoreable or unknown routes and never scores missing entries", () => {
    const candidates = [
      candidate({ routeId: "ok" }),
      candidate({ routeId: "failed", status: "failed" }),
      candidate({ routeId: "unscored" }),
    ];
    const entries = [
      entry("ok", 0.8, 0.9),
      entry("failed", 1, 1),
      entry("ghost", 1, 1),
    ];

    const result = rankMoaCandidates(candidates, entries);

    expect(result.scored.map((item) => item.routeId)).toEqual(["ok"]);
    expect(result.kept.map((item) => item.routeId)).toEqual(["ok"]);
  });

  it("does not mutate its inputs and computes the composite mean", () => {
    const candidates = [candidate({ routeId: "r1" }), candidate({ routeId: "r2" })];
    const entries = [entry("r2", 0.5, 0.7), entry("r1", 0.9, 0.9)];
    const candidatesBefore = JSON.stringify(candidates);
    const entriesBefore = JSON.stringify(entries);

    rankMoaCandidates(candidates, entries);

    expect(JSON.stringify(candidates)).toBe(candidatesBefore);
    expect(JSON.stringify(entries)).toBe(entriesBefore);
    expect(moaCompositeScore({ executionScore: 0.5, proposalScore: 0.7 })).toBeCloseTo(0.6, 10);
  });
});

describe("buildMoaInjection", () => {
  it("returns null when nothing is kept (no injection)", () => {
    expect(buildMoaInjection("c1", [])).toBeNull();
  });

  it("returns null when no kept candidate has a usable summary", () => {
    const dropped: MoaScoredCandidate[] = [
      { routeId: "r1", executionScore: 1, proposalScore: 1, kept: false, candidate: candidate({ routeId: "r1" }) },
    ];
    const blank: MoaScoredCandidate[] = [
      {
        routeId: "r1",
        executionScore: 1,
        proposalScore: 1,
        kept: true,
        rank: 1,
        candidate: candidate({ routeId: "r1", summary: "   " }),
      },
    ];
    expect(buildMoaInjection("c1", dropped)).toBeNull();
    expect(buildMoaInjection("c1", blank)).toBeNull();
  });

  it("numbers markers [MoA#1]..[MoA#k] in the given order with summaries and the citation contract", () => {
    const injection = buildMoaInjection("session:1:1:verifier", keptList(["r1", 0.9, 0.9], ["r2", 0.8, 0.8], ["r3", 0.5, 0.7]));

    expect(injection).not.toBeNull();
    if (!injection) return;

    expect(injection.consultationId).toBe("session:1:1:verifier");
    expect(injection.entries).toEqual([
      { marker: "[MoA#1]", routeId: "r1", text: "proposal from r1" },
      { marker: "[MoA#2]", routeId: "r2", text: "proposal from r2" },
      { marker: "[MoA#3]", routeId: "r3", text: "proposal from r3" },
    ]);
    // Every numeric marker in the block appears exactly once, in rank order.
    expect(injection.text.match(/\[MoA#\d+\]/g)).toEqual(["[MoA#1]", "[MoA#2]", "[MoA#3]"]);
    expect(injection.text.indexOf("[MoA#1]")).toBeLessThan(injection.text.indexOf("[MoA#2]"));
    expect(injection.text.indexOf("[MoA#2]")).toBeLessThan(injection.text.indexOf("[MoA#3]"));
    expect(injection.text).toContain("[MoA#1] proposal from r1");
    expect(injection.text).toContain("[MoA#3] proposal from r3");

    // Citation contract: the template requires citing the marker when adopting,
    // and is marked request-only; adoption citation is an observable proxy only.
    expect(injection.text).toContain(MOA_INJECTION_INSTRUCTIONS);
    expect(injection.text).toMatch(/adopt/i);
    expect(injection.text).toMatch(/cite/i);
    expect(injection.text).toContain("[MoA#<number>]");
    expect(injection.text).toMatch(/request only/i);
  });

  it("skips non-kept entries and keeps numbering contiguous", () => {
    const mixed: MoaScoredCandidate[] = [
      { routeId: "drop", executionScore: 0.1, proposalScore: 0.1, kept: false, candidate: candidate({ routeId: "drop" }) },
      ...keptList(["keep-a", 0.9, 0.9], ["keep-b", 0.8, 0.8]),
    ];

    const injection = buildMoaInjection("c2", mixed);
    expect(injection?.entries.map((item) => [item.marker, item.routeId])).toEqual([
      ["[MoA#1]", "keep-a"],
      ["[MoA#2]", "keep-b"],
    ]);
    expect(injection?.text).not.toContain("proposal from drop");
  });
});

describe("MoA scoring flow (prompt -> parse -> rank -> injection)", () => {
  it("keeps passing candidates, ranks them and injects markers in rank order", () => {
    const candidates = [
      candidate({ routeId: "r1", summary: "Refactor the parser first" }),
      candidate({ routeId: "r2", summary: "Add integration tests" }),
      candidate({ routeId: "r3", summary: "Rewrite everything" }),
    ];

    const prompt = buildMoaScoringPrompt({
      goal: "Fix the flaky scoring test",
      recentActivity: "Test failed twice on the boundary case.",
      candidates,
    });
    expect(prompt).toContain("routeId: r1");

    // Simulated decision-model reply: r1 passes, r2 passes (on the boundary),
    // r3 falls below the proposal threshold, r2's reason is omitted.
    const reply = JSON.stringify({
      scores: [
        { routeId: "r1", executionScore: 0.9, proposalScore: 0.8, reason: "Direct fix." },
        { routeId: "r2", executionScore: 0.5, proposalScore: 0.7 },
        { routeId: "r3", executionScore: 0.9, proposalScore: 0.69, reason: "Too risky." },
      ],
    });

    const parsed = parseMoaScoringOutput(reply, candidates);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const decision = rankMoaCandidates(candidates, parsed.entries);
    expect(decision.kept.map((item) => [item.routeId, item.rank])).toEqual([
      ["r1", 1],
      ["r2", 2],
    ]);

    const injection = buildMoaInjection("s1:1:1:main_requested", decision.kept);
    expect(injection?.entries).toEqual([
      { marker: "[MoA#1]", routeId: "r1", text: "Refactor the parser first" },
      { marker: "[MoA#2]", routeId: "r2", text: "Add integration tests" },
    ]);
    expect(injection?.text.match(/\[MoA#\d+\]/g)).toEqual(["[MoA#1]", "[MoA#2]"]);
  });

  it("injects nothing when the decision reply cannot be parsed or nothing passes", () => {
    const candidates = [candidate({ routeId: "r1" }), candidate({ routeId: "r2" })];

    const broken = parseMoaScoringOutput("not json at all", candidates);
    expect(broken.ok).toBe(false);
    const brokenDecision = broken.ok ? rankMoaCandidates(candidates, broken.entries) : null;
    expect(brokenDecision).toBeNull();

    const lowReply = parseMoaScoringOutput(
      JSON.stringify({
        scores: [
          { routeId: "r1", executionScore: 0.5, proposalScore: 0.69 },
          { routeId: "r2", executionScore: 0.49, proposalScore: 0.9 },
        ],
      }),
      candidates,
    );
    expect(lowReply.ok).toBe(true);
    if (!lowReply.ok) return;
    const decision = rankMoaCandidates(candidates, lowReply.entries);
    expect(decision.kept).toEqual([]);
    expect(buildMoaInjection("c3", decision.kept)).toBeNull();
  });
});
