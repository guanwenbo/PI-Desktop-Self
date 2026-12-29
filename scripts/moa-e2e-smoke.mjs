#!/usr/bin/env node
/**
 * MoA cross-layer end-to-end smoke (REQ-20261217-pi-moa-mode, T-31, AC-01..AC-13).
 *
 * Walks the wired layers with injectable stubs at the real external edges:
 *
 *   settings config (MoaConfig / legacy strategyReference)
 *     -> launch assembly (`resolveHeadlessMoaLaunch`: session override -> default
 *        group, provider/secret resolution, thinking clamp, per-route bindings)
 *     -> strategy session runtime (`createMoaConsultSession` + real MoA bridge,
 *        orchestrator, verifier, scoring, experience reporter)
 *     -> telemetry JSONL (`<dataDir>/logs/moa-telemetry.jsonl`)
 *     -> experience table (in-memory stand-in for host-core
 *        `moa_experience_record` / `moa_experience_finalize`; the real SQLite
 *        repository and RPC are covered by host-core Rust tests)
 *     -> report (`scripts/moa-report.mjs` `runCli` over the real JSONL and the
 *        stand-in RPC) and panel logic (`loadMoaPanel`).
 *
 * Only the model transport (stub provider callers) and the host-core RPC
 * boundary (in-memory table) are stubs; the layers between them are production
 * modules built from `dist/` (`pnpm build:js` / tsc must have run).
 *
 * Exports `runMoaE2eSmoke()` so a node:test can assert the artifacts, and runs
 * itself as a CLI when executed directly (exit 0 = all checks passed).
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { resolveMoaConfig, resolveMoaGroup, resolveMoaDecisionModel } from "../packages/agent-runtime/dist/moa/model-group.js";
import { createMoaTelemetryForDataDir, moaTelemetryPath } from "../packages/agent-runtime/dist/moa/telemetry.js";
import { createMoaExperienceReporter } from "../packages/agent-runtime/dist/moa/experience.js";
import { createMoaConsultSession } from "../packages/agent-runtime/dist/consult-session.js";
import { resolveHeadlessMoaLaunch } from "../packages/host-runtime/dist/launch-moa.js";
import { runCli, loadTelemetry } from "./moa-report.mjs";

const VERIFIER_MARK = "You are the MoA verifier";

/** In-memory stand-in for host-core `moa_experience` RPCs (mirrors Rust summary). */
export function createFakeExperienceTable() {
  const rows = new Map();
  const calls = [];
  const rpc = {
    async record(input) {
      calls.push({ kind: "record", input });
      if (rows.has(input.consultationId)) return { inserted: false };
      rows.set(input.consultationId, {
        id: rows.size + 1,
        consultationId: input.consultationId,
        sessionId: input.sessionId,
        taskId: input.taskId ?? null,
        turnIndex: input.round,
        consultationSeq: input.seq,
        triggerSource: input.triggerSource,
        triggerReason: input.triggerReason,
        candidateCount: input.candidateCount,
        injected: input.injected,
        adopted: null,
        outcome: "pending",
        timingClass: null,
        tokensReference: input.tokensReference,
        tokensDecision: input.tokensDecision,
        costUsd: input.costUsd ?? null,
        latencyMs: input.latencyMs,
        policyRevision: input.policyRevision ?? null,
        createdAt: input.createdAt ?? Date.now(),
        finalizedAt: null,
      });
      return { inserted: true };
    },
    async finalize(input) {
      calls.push({ kind: "finalize", input });
      let row = rows.get(input.consultationId);
      if (!row) {
        row = {
          id: rows.size + 1,
          consultationId: input.consultationId,
          sessionId: input.sessionId ?? null,
          taskId: input.taskId ?? null,
          turnIndex: input.round ?? 0,
          consultationSeq: input.seq ?? 0,
          triggerSource: input.triggerSource ?? "missed_scan",
          triggerReason: input.triggerReason ?? "no_progress",
          candidateCount: input.candidateCount ?? 0,
          injected: input.injected ?? false,
          adopted: null,
          outcome: "pending",
          timingClass: null,
          tokensReference: input.tokensReference ?? 0,
          tokensDecision: input.tokensDecision ?? 0,
          costUsd: input.costUsd ?? null,
          latencyMs: input.latencyMs ?? 0,
          policyRevision: input.policyRevision ?? null,
          createdAt: input.createdAt ?? Date.now(),
          finalizedAt: null,
        };
        rows.set(input.consultationId, row);
      }
      if (input.adopted !== undefined) row.adopted = input.adopted;
      if (input.outcome !== undefined) row.outcome = input.outcome;
      if (input.timingClass !== undefined) row.timingClass = input.timingClass;
      if (input.tokensReference !== undefined) row.tokensReference = input.tokensReference;
      if (input.tokensDecision !== undefined) row.tokensDecision = input.tokensDecision;
      if (input.costUsd !== undefined) row.costUsd = input.costUsd;
      if (input.finalizedAt !== undefined) row.finalizedAt = input.finalizedAt;
      return { finalized: true };
    },
  };
  function summary() {
    const list = [...rows.values()];
    const total = list.length;
    const successes = list.filter((row) => row.outcome === "success").length;
    const costs = list.map((row) => row.costUsd).filter((value) => typeof value === "number");
    const avgCostUsd = costs.length > 0 ? costs.reduce((a, b) => a + b, 0) / costs.length : null;
    const latencies = list.map((row) => row.latencyMs).sort((a, b) => a - b);
    const rank = Math.max(1, Math.ceil((total * 95) / 100)) - 1;
    const p95LatencyMs = total > 0 ? latencies[Math.min(rank, latencies.length - 1)] : 0;
    const timing = { tooEarly: 0, tooLate: 0, missed: 0, duplicate: 0, normal: 0 };
    for (const row of list) {
      if (row.timingClass === "too_early") timing.tooEarly += 1;
      else if (row.timingClass === "too_late") timing.tooLate += 1;
      else if (row.timingClass === "missed") timing.missed += 1;
      else if (row.timingClass === "duplicate") timing.duplicate += 1;
      else if (row.timingClass === "normal") timing.normal += 1;
    }
    return {
      total,
      successRate: total === 0 ? 0 : successes / total,
      avgCostUsd,
      p95LatencyMs,
      timing,
    };
  }
  return { rows, calls, rpc, summary };
}

function providerRows() {
  const row = (id, modelId) => ({
    id,
    name: id,
    enabled: true,
    authKind: "api_key",
    baseUrl: `http://127.0.0.1:9/${id}`,
    models: [modelId],
  });
  return [
    row("p-main", "m-main"),
    row("p-ref1", "m-ref1"),
    row("p-ref2", "m-ref2"),
    row("p-ref3", "m-ref3"),
    row("p-dec", "m-dec"),
  ];
}

function effectiveModelConfig(row) {
  // Claim a reasoning ladder capped at "medium" for every stub model so the
  // "high" request is clamped by the real resolver.
  return {
    modelConfig: { contextWindow: 128000, maxTokens: 8192 },
    capabilities: {
      supportsReasoning: true,
      supportedThinkingLevels: ["off", "minimal", "low", "medium"],
    },
  };
}

const baseProviderInput = (overrides = {}) => ({
  providers: providerRows(),
  getSecret: async (id) => `sk-stub-${id}`,
  effectiveModelConfig,
  log: () => {},
  ...overrides,
});

export function buildConfiguredMoa() {
  return {
    revision: 3,
    defaultGroupId: "groupA",
    modelGroups: [
      {
        id: "groupA",
        name: "Group A",
        routes: [
          { id: "primary", providerId: "p-main", modelId: "m-main", role: "primary" },
          {
            id: "ref-a",
            providerId: "p-ref1",
            modelId: "m-ref1",
            role: "reference",
            thinkingLevel: "high",
          },
          {
            id: "ref-b",
            providerId: "p-ref2",
            modelId: "m-ref2",
            role: "reference",
            thinkingLevel: "low",
          },
        ],
      },
      {
        id: "groupB",
        name: "Group B",
        routes: [
          { id: "primary", providerId: "p-main", modelId: "m-main", role: "primary" },
          { id: "ref-c", providerId: "p-ref3", modelId: "m-ref3", role: "reference" },
        ],
      },
      {
        id: "groupDisabled",
        name: "Disabled",
        enabled: false,
        routes: [{ id: "primary", providerId: "p-main", modelId: "m-main" }],
      },
    ],
    decisionModel: { mode: "follow-primary" },
    thresholds: { execution: 0.5, proposal: 0.7 },
    verifier: { interval: 10 },
  };
}

function usage(input, output) {
  return { inputTokens: input, outputTokens: output, totalTokens: input + output };
}

/**
 * Stub provider callers: reference routes propose in parallel, the decision
 * model either scores candidates or answers the verifier. Records every call.
 */
function createStubModel({ decisionFailure = false, verifierTrigger = false, holdReference = false } = {}) {
  const referenceCalls = [];
  const decisionCalls = [];
  let releaseReferences = null;
  let referenceGate = null;
  if (holdReference) {
    referenceGate = new Promise((resolve) => {
      releaseReferences = resolve;
    });
  }
  const callReference = async (route, _input, options) => {
    referenceCalls.push(`start:${route.id}`);
    if (holdReference) {
      await new Promise((resolve, reject) => {
        const onAbort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        options.signal?.addEventListener("abort", onAbort, { once: true });
        referenceGate.then(resolve);
      });
    }
    referenceCalls.push(`end:${route.id}`);
    return {
      status: "ok",
      text: `Proposal from ${route.modelId}: run the failing test first.`,
      usage: usage(100, 50),
      usageUnknown: false,
      attempts: 1,
      latencyMs: 12,
    };
  };
  const callDecision = async (decision, input, _options) => {
    decisionCalls.push({ modelId: decision.modelId, systemPrompt: input.systemPrompt });
    if (decisionFailure) {
      return {
        status: "failed",
        usageUnknown: true,
        attempts: 3,
        latencyMs: 30,
        errorCode: "STREAM_FAILED",
        errorMessage: "stub provider always fails",
      };
    }
    if (input.systemPrompt.includes(VERIFIER_MARK)) {
      const verdict = verifierTrigger
        ? { trigger: true, reason: "off_track", rationale: "stub drift" }
        : { trigger: false, reason: null, rationale: "on track" };
      return {
        status: "ok",
        text: JSON.stringify(verdict),
        usage: usage(40, 10),
        usageUnknown: false,
        attempts: 1,
        latencyMs: 5,
      };
    }
    const scores = {
      scores: [
        { routeId: "ref-a", executionScore: 0.9, proposalScore: 0.9, reason: "concrete" },
        { routeId: "ref-b", executionScore: 0.4, proposalScore: 0.4, reason: "vague" },
        { routeId: "ref-c", executionScore: 0.8, proposalScore: 0.8, reason: "concrete" },
      ],
    };
    return {
      status: "ok",
      text: JSON.stringify(scores),
      usage: usage(80, 20),
      usageUnknown: false,
      attempts: 1,
      latencyMs: 8,
    };
  };
  return {
    referenceCalls,
    decisionCalls,
    callReference,
    callDecision,
    release: () => releaseReferences?.(),
  };
}

function createWriter(dataDir) {
  const writer = createMoaTelemetryForDataDir(dataDir);
  return writer;
}

async function readEvents(dataDir) {
  try {
    const raw = await readFile(moaTelemetryPath(dataDir), "utf8");
    return raw
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line));
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
}

const waitFor = async (predicate, label, timeoutMs = 2000) => {
  const start = Date.now();
  for (;;) {
    if (predicate()) return;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

export async function runMoaE2eSmoke(options = {}) {
  const ownDir = !options.dataDir;
  const dataDir = options.dataDir ?? (await mkdtemp(join(tmpdir(), "moa-e2e-smoke-")));
  const artifact = {
    dataDir,
    checks: {},
    launch: {},
    mainSession: {},
    verifierSession: {},
    nonStrategy: {},
    failureSession: {},
    abortSession: {},
    telemetry: [],
    experience: null,
    report: null,
    panel: null,
  };
  try {
    const configured = buildConfiguredMoa();
    const primary = { providerId: "p-main", modelId: "m-main" };

    // ---- AC-01: legacy strategyReference migrates to a model group ----------
    const migrated = resolveMoaConfig(
      {
        strategyReference: { providerId: "p-ref1", modelId: "m-ref1", thinkingLevel: "high" },
        defaultProviderId: "p-main",
        defaultModelId: "m-main",
      },
      primary,
    );
    assert.ok(migrated, "legacy strategyReference must migrate");
    assert.equal(migrated.defaultGroupId, "legacy-strategy-reference");
    const migratedGroup = migrated.modelGroups[0];
    assert.equal(migratedGroup.routes[0].providerId, "p-main");
    assert.equal(migratedGroup.routes[0].modelId, "m-main");
    assert.equal(migratedGroup.routes[1].providerId, "p-ref1");
    assert.equal(migratedGroup.routes[1].thinkingLevel, "high");
    assert.deepEqual(migrated.decisionModel, { mode: "follow-primary" });
    // Pure + idempotent: feeding the migrated config back changes nothing.
    const again = resolveMoaConfig({ moa: migrated }, primary);
    assert.deepEqual(again, migrated);
    const legacyLaunch = await resolveHeadlessMoaLaunch({
      sessionId: "s-legacy",
      session: {},
      settings: {
        strategyReference: { providerId: "p-ref1", modelId: "m-ref1", thinkingLevel: "high" },
      },
      primary,
      ...baseProviderInput(),
    });
    assert.ok(legacyLaunch, "legacy migration must produce a launch config");
    assert.equal(legacyLaunch.group.routes.length, 2);
    assert.equal(legacyLaunch.group.routes[1].thinkingLevel, "medium", "high clamps to medium");
    assert.ok(legacyLaunch.providers.primary, "primary route provider resolved");
    assert.ok(legacyLaunch.providers.reference, "reference route provider resolved");
    artifact.launch.legacy = legacyLaunch;
    artifact.checks["AC-01"] = true;

    // ---- AC-07: settings config persisted shape -> launch assembly ----------
    const settings = { moa: configured };
    const defaultLaunch = await resolveHeadlessMoaLaunch({
      sessionId: "s-default",
      session: {},
      settings,
      primary,
      ...baseProviderInput(),
    });
    assert.ok(defaultLaunch, "configured default group must launch");
    assert.equal(defaultLaunch.group.id, "groupA");
    assert.equal(defaultLaunch.revision, 3);
    assert.equal(defaultLaunch.group.routes.length, 3);
    const refA = defaultLaunch.group.routes.find((route) => route.id === "ref-a");
    assert.equal(refA.thinkingLevel, "medium", "reference thinking clamped to model ladder");
    assert.deepEqual(defaultLaunch.providers["ref-a"].modelId, "m-ref1");
    // Decision model absent/follow-primary resolves to the primary route model.
    const resolvedGroup = resolveMoaGroup(configured.modelGroups[0], () => ({
      supportsReasoning: true,
      supportedThinkingLevels: ["off", "low", "medium"],
    }));
    assert.equal(resolvedGroup.ok, true);
    const decision = resolveMoaDecisionModel(configured.decisionModel, resolvedGroup.group);
    assert.equal(decision.ok, true);
    assert.equal(decision.decision.mode, "follow-primary");
    assert.equal(decision.decision.modelId, "m-main");
    // Validation boundary: duplicate route ids are rejected.
    const duplicate = resolveMoaGroup({
      id: "dup",
      name: "Dup",
      routes: [
        { id: "r", providerId: "p-main", modelId: "m-main" },
        { id: "r", providerId: "p-ref1", modelId: "m-ref1" },
      ],
    });
    assert.deepEqual(duplicate, { ok: false, error: "duplicate-route-id" });
    artifact.launch.default = defaultLaunch;
    artifact.checks["AC-07"] = true;

    // ---- AC-08: session override -> default fallback ------------------------
    const overrideLaunch = await resolveHeadlessMoaLaunch({
      sessionId: "s-override",
      session: { moaGroupId: "groupB" },
      settings,
      primary,
      ...baseProviderInput(),
    });
    assert.ok(overrideLaunch);
    assert.equal(overrideLaunch.group.id, "groupB");
    assert.deepEqual(
      overrideLaunch.group.routes.map((route) => route.modelId),
      ["m-main", "m-ref3"],
      "override group routes drive the session",
    );
    const fallbackLaunch = await resolveHeadlessMoaLaunch({
      sessionId: "s-fallback",
      session: { moaGroupId: "groupDisabled" },
      settings,
      primary,
      ...baseProviderInput(),
    });
    assert.ok(fallbackLaunch, "disabled override falls back to the default group");
    assert.equal(fallbackLaunch.group.id, "groupA");
    const noDefault = structuredClone(configured);
    noDefault.modelGroups[0].enabled = false;
    const disabledLaunch = await resolveHeadlessMoaLaunch({
      sessionId: "s-disabled",
      session: {},
      settings: { moa: noDefault },
      primary,
      ...baseProviderInput(),
    });
    assert.equal(disabledLaunch, undefined, "disabled default disables MoA for the session");
    artifact.launch.override = overrideLaunch;
    artifact.checks["AC-08"] = true;

    // ---- AC-02..05, AC-09, AC-10: strategy session walkthrough -------------
    const writer = createWriter(dataDir);
    const table = createFakeExperienceTable();
    const reporter = createMoaExperienceReporter({ rpc: table.rpc, telemetry: writer });
    const stub = createStubModel();
    const sessionGroup = resolveMoaGroup(defaultLaunch.group).group;
    const session = createMoaConsultSession({
      mode: "strategy",
      sessionId: "s-main",
      group: sessionGroup,
      decisionModel: decision.decision,
      callReference: stub.callReference,
      callDecision: stub.callDecision,
      telemetry: writer,
      experience: reporter,
      verifierInterval: defaultLaunch.verifier?.interval ?? 10,
    });
    assert.equal(session.enabled, true);

    // Round 1 without a trigger: no consultation, no calls, no injection.
    const quiet = await session.prepareNextTurn({ goal: "Fix the failing build" });
    assert.equal(quiet.round, 1);
    assert.equal(quiet.injection, null);
    assert.equal(stub.referenceCalls.length, 0);

    // Main model requests a second opinion -> concurrent references -> scoring.
    assert.deepEqual(
      session.observeAssistantMessage("I am unsure which approach to take. [[second-opinion]]"),
      { marker: true },
    );
    const consulted = await session.prepareNextTurn({
      goal: "Fix the failing build",
      recentActivity: "npm test fails on auth.spec.ts",
      recentActions: ["ran tests"],
      toolFeedback: ["auth.spec.ts:42 expected 200 got 401"],
    });
    assert.equal(consulted.round, 2);
    assert.equal(consulted.trigger?.source, "main_requested");
    assert.ok(consulted.consultation, "consultation result present");
    assert.equal(consulted.consultation.consultationId, "s-main:2:1:main_requested");
    assert.ok(stub.referenceCalls.includes("start:ref-a") && stub.referenceCalls.includes("start:ref-b"));
    assert.equal(consulted.consultation.candidates.filter((c) => c.status === "ok").length, 2);
    assert.equal(consulted.consultation.injected, true);
    assert.deepEqual(consulted.consultation.keptRouteIds, ["ref-a"], "execution/proposal thresholds filter");
    assert.deepEqual(consulted.consultation.keptMarkers, ["[MoA#1]"]);
    assert.ok(consulted.injection, "request-only injection block returned");
    assert.match(consulted.injection.text, /\[MoA#1\]/);
    assert.ok(consulted.consultation.tokensReference > 0, "reference usage captured");
    assert.ok(consulted.consultation.tokensDecision > 0, "decision usage captured");
    artifact.mainSession.consultation = consulted.consultation;
    artifact.checks["AC-02"] = true;
    artifact.checks["AC-04"] = true;
    artifact.checks["AC-09"] = true;

    // Primary adopts the injected marker (AC-05), then the task succeeds.
    session.observeAssistantMessage("Adopted [MoA#1] and fixed the auth check.");
    await waitFor(() => table.rows.get("s-main:2:1:main_requested")?.adopted === true, "adoption");
    const finalized = session.finalizeTaskOutcome("success", {
      endRound: session.currentRound,
      tokensMain: 1200,
    });
    assert.ok(finalized?.classified.some((entry) => entry.consultationId === "s-main:2:1:main_requested"));
    await reporter.flush();
    await writer.flush();
    const row = table.rows.get("s-main:2:1:main_requested");
    assert.ok(row, "experience row recorded");
    assert.equal(row.outcome, "success");
    assert.equal(row.timingClass, "normal");
    assert.equal(row.adopted, true);
    assert.equal(row.injected, true);
    assert.equal(row.candidateCount, 2);
    assert.ok(row.tokensReference > 0 && row.tokensDecision > 0);
    artifact.experience = row;
    artifact.checks["AC-05"] = true;
    artifact.checks["AC-06"] = true;

    const events = await readEvents(dataDir);
    artifact.telemetry = events;
    const types = events.map((event) => event.type);
    for (const expectedType of [
      "moa.consultation.requested",
      "moa.candidate.completed",
      "moa.scored",
      "moa.injected",
      "moa.experience.recorded",
      "moa.adopted",
      "moa.task.outcome",
    ]) {
      assert.ok(types.includes(expectedType), `telemetry missing ${expectedType}`);
    }
    assert.equal(types.filter((type) => type === "moa.candidate.completed").length, 2);
    const mainEvents = events.filter((event) => event.sessionId === "s-main");
    const seqs = mainEvents.map((event) => event.eventSeq);
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), "eventSeq monotonic");
    assert.equal(new Set(seqs).size, seqs.length, "eventSeq unique");
    const rawTelemetry = await readFile(moaTelemetryPath(dataDir), "utf8");
    assert.doesNotMatch(rawTelemetry, /[[\w-]*second-opinion|auth\.spec\.ts:42/);
    assert.doesNotMatch(rawTelemetry, /sk-stub-/);
    const requested = events.find((event) => event.type === "moa.consultation.requested" && event.sessionId === "s-main");
    assert.equal(requested.consultationId, "s-main:2:1:main_requested");
    assert.equal(requested.trigger, "main_requested");
    const outcomeEvent = events.find((event) => event.type === "moa.task.outcome" && event.sessionId === "s-main");
    assert.equal(outcomeEvent.outcome, "success");
    assert.equal(outcomeEvent.tokensMain, 1200);
    assert.ok(outcomeEvent.tokensReference > 0 && outcomeEvent.tokensDecision > 0);
    assert.equal(outcomeEvent.timingClass, "normal");
    artifact.checks["AC-10"] = true;

    // ---- AC-03: periodic verifier (independent decision short call) --------
    const verifierTable = createFakeExperienceTable();
    const verifierStub = createStubModel({ verifierTrigger: true });
    const verifierSession = createMoaConsultSession({
      mode: "strategy",
      sessionId: "s-verifier",
      group: sessionGroup,
      decisionModel: decision.decision,
      callReference: verifierStub.callReference,
      callDecision: verifierStub.callDecision,
      experience: createMoaExperienceReporter({ rpc: verifierTable.rpc }),
      verifierInterval: 1,
    });
    const verified = await verifierSession.prepareNextTurn({
      goal: "Keep the build green",
      recentActions: ["edit a.ts", "edit b.ts"],
      toolFeedback: ["typecheck failed twice"],
    });
    assert.equal(verifierStub.decisionCalls.length >= 1, true, "verifier consulted the decision model");
    assert.ok(verifierStub.decisionCalls[0].systemPrompt.includes(VERIFIER_MARK));
    assert.equal(verified.trigger?.source, "verifier");
    assert.equal(verified.trigger?.reason, "off_track");
    assert.ok(verified.consultation, "verifier trigger ran a consultation");
    assert.equal(verified.consultation?.injected, true);
    artifact.verifierSession.result = verified.consultation;
    artifact.checks["AC-03"] = true;

    // ---- AC-11: Agent / Plan / Goal build no bridge and change nothing -----
    const nonStrategyStub = createStubModel();
    for (const mode of ["agent", "plan", "goal"]) {
      const nonStrategy = createMoaConsultSession({
        mode,
        sessionId: `s-${mode}`,
        group: sessionGroup,
        decisionModel: decision.decision,
        callReference: nonStrategyStub.callReference,
        callDecision: nonStrategyStub.callDecision,
        telemetry: writer,
        experience: reporter,
        verifierInterval: 1,
      });
      assert.equal(nonStrategy.enabled, false);
      assert.equal(nonStrategy.observeAssistantMessage("[[second-opinion]]").marker, false);
      const boundary = await nonStrategy.prepareNextTurn({ goal: "x" });
      assert.equal(boundary.round, 0);
      assert.equal(boundary.injection, null);
      assert.equal(nonStrategy.finalizeTaskOutcome("success"), null);
      nonStrategy.dispose("abandoned");
    }
    assert.equal(nonStrategyStub.referenceCalls.length, 0);
    assert.equal(nonStrategyStub.decisionCalls.length, 0);
    artifact.nonStrategy.calls = nonStrategyStub.referenceCalls.length + nonStrategyStub.decisionCalls.length;
    artifact.checks["AC-11"] = true;

    // ---- AC-13: decision failure skips without injection; Stop aborts ------
    const failTable = createFakeExperienceTable();
    const failStub = createStubModel({ decisionFailure: true });
    const failSession = createMoaConsultSession({
      mode: "strategy",
      sessionId: "s-fail",
      group: sessionGroup,
      decisionModel: decision.decision,
      callReference: failStub.callReference,
      callDecision: failStub.callDecision,
      telemetry: writer,
      experience: createMoaExperienceReporter({ rpc: failTable.rpc }),
      verifierInterval: 10,
    });
    failSession.observeAssistantMessage("[[second-opinion]]");
    const failed = await failSession.prepareNextTurn({ goal: "Fix it" });
    assert.equal(failed.injection, null, "failed decision model never injects");
    assert.equal(failed.consultation?.injected, false);
    assert.equal(failed.consultation?.skipReason, "decision_failed");
    await writer.flush();
    const skippedEvents = await readEvents(dataDir);
    assert.ok(
      skippedEvents.some(
        (event) =>
          event.type === "moa.skipped" &&
          event.sessionId === "s-fail" &&
          event.reason === "decision_failed",
      ),
      "telemetry records decision_failed skip",
    );
    failSession.dispose("failure");
    artifact.failureSession.skipReason = failed.consultation?.skipReason;

    const abortStub = createStubModel({ holdReference: true });
    const abortTable = createFakeExperienceTable();
    const abortSession = createMoaConsultSession({
      mode: "strategy",
      sessionId: "s-abort",
      group: sessionGroup,
      decisionModel: decision.decision,
      callReference: abortStub.callReference,
      callDecision: abortStub.callDecision,
      experience: createMoaExperienceReporter({ rpc: abortTable.rpc }),
      verifierInterval: 10,
    });
    abortSession.observeAssistantMessage("[[second-opinion]]");
    const pending = abortSession.prepareNextTurn({ goal: "Abort me" });
    await waitFor(() => abortStub.referenceCalls.length >= 2, "references in flight");
    abortSession.stop();
    const aborted = await pending;
    assert.equal(aborted.injection, null, "Stop never injects candidates");
    assert.equal(aborted.consultation?.injected ?? false, false);
    abortStub.release();
    abortSession.dispose("abandoned");
    artifact.abortSession.injected = aborted.injection;
    artifact.checks["AC-13"] = true;

    // ---- AC-06: report and panel read the same telemetry + experience ------
    let jsonOut = "";
    let errOut = "";
    const code = await runCli(["--data-dir", dataDir, "--json"], {
      readTelemetry: () => loadTelemetry(dataDir),
      callRpc: async () => ({ summary: table.summary(), rows: [...table.rows.values()] }),
      write: (text) => {
        jsonOut += text;
      },
      writeError: (text) => {
        errOut += text;
      },
    });
    assert.equal(code, 0, `moa-report failed: ${errOut}`);
    const report = JSON.parse(jsonOut);
    assert.equal(report.experience.total, table.summary().total);
    assert.equal(report.experience.timing.normal >= 1, true);
    assert.equal(report.experience.successRate, table.summary().successRate);
    assert.ok(report.sources.telemetryEventsRead >= 1, "report read the real telemetry JSONL");
    assert.ok(report.telemetry.consultations >= 1, "report saw the main consultation");
    assert.equal(report.sources.telemetryMalformedLines, 0, "telemetry JSONL parsed cleanly");
    artifact.report = {
      experience: report.experience,
      telemetryEvents: report.sources.telemetryEventsRead,
      telemetry: report.telemetry,
    };

    const panelModule = await import(
      pathToFileURL(new URL("../apps/desktop/src/components/settings/moa-panel.ts", import.meta.url).pathname).href
    );
    const panelSummary = table.summary();
    const panelOutcome = await panelModule.loadMoaPanel({
      experienceSummary: async () => panelSummary,
      policyGet: async () => ({ revision: 2, contentHash: "sha256:stub", content: "{}", publishedAt: 1 }),
      policyRollback: async () => ({
        revision: 1,
        contentHash: "sha256:stub",
        content: "{}",
        publishedAt: 0,
      }),
    });
    assert.equal(panelOutcome.ok, true);
    assert.equal(panelOutcome.ok && panelOutcome.summary.total, panelSummary.total);
    assert.equal(panelOutcome.ok && panelOutcome.summary.timing.normal >= 1, true);
    assert.equal(panelOutcome.ok && panelOutcome.policy?.revision, 2);
    artifact.panel = {
      ok: panelOutcome.ok,
      summary: panelOutcome.ok ? panelOutcome.summary : null,
    };
    artifact.checks["AC-06"] = true;
    artifact.checks["AC-12"] = false; // gates/CI are separate commands, recorded by T-31 report
    return artifact;
  } finally {
    if (ownDir && !options.keep) {
      await rm(dataDir, { recursive: true, force: true });
    }
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  runMoaE2eSmoke()
    .then(async (result) => {
      const { assertStageBudget } = await import("./e2e/stage-budget.mjs");
      const planned = Array.from({ length: 13 }, (_, i) => `AC-${String(i + 1).padStart(2, "0")}`);
      assertStageBudget({
        planned,
        allowSkipped: ["AC-12"],
        results: Object.entries(result.checks).map(([id, ok]) => ({
          id,
          ok: Boolean(ok),
          skipped: id === "AC-12" && !ok,
        })),
      });
      const checks = Object.entries(result.checks)
        .filter(([, ok]) => ok)
        .map(([key]) => key);
      process.stdout.write(
        `moa-e2e-smoke OK: ${checks.join(", ")}\n` +
          `telemetry events: ${result.telemetry.length}, experience rows: ${result.experience ? 1 : 0}\n`,
      );
    })
    .catch((error) => {
      process.stderr.write(`moa-e2e-smoke FAILED: ${error?.stack ?? String(error)}\n`);
      process.exitCode = 1;
    });
}
