import { describe, expect, it } from "vitest";
import {
  MOA_CANDIDATE_STATUSES,
  MOA_DEFAULT_DECISION_MODEL,
  MOA_DEFAULT_EXECUTION_SCORE_THRESHOLD,
  MOA_DEFAULT_PROPOSAL_SCORE_THRESHOLD,
  MOA_DEFAULT_VERIFIER_INTERVAL,
  MOA_ERROR_CODES,
  MOA_OUTCOMES,
  MOA_POLICY_SOURCES,
  MOA_POLICY_STATUSES,
  MOA_PROGRESS_STAGES,
  MOA_SKIP_REASONS,
  MOA_TIMING_CLASSES,
  MOA_TRIGGER_REASONS,
  MOA_TRIGGER_SOURCES,
} from "./moa.js";

describe("moa contract constants", () => {
  it("keeps the documented config defaults", () => {
    expect(MOA_DEFAULT_VERIFIER_INTERVAL).toBe(10);
    expect(MOA_DEFAULT_EXECUTION_SCORE_THRESHOLD).toBe(0.5);
    expect(MOA_DEFAULT_PROPOSAL_SCORE_THRESHOLD).toBe(0.7);
    expect(MOA_DEFAULT_DECISION_MODEL).toEqual({ mode: "follow-primary" });
  });

  it("enumerates trigger sources, reasons and timing classes", () => {
    expect(MOA_TRIGGER_SOURCES).toEqual(["main_requested", "verifier", "missed_scan"]);
    expect(MOA_TRIGGER_REASONS).toContain("no_progress");
    expect(MOA_TIMING_CLASSES).toEqual([
      "too_early",
      "too_late",
      "missed",
      "duplicate",
      "normal",
    ]);
    expect(MOA_SKIP_REASONS).toEqual(["failed_all_routes", "decision_failed", "aborted", "budget"]);
    expect(MOA_PROGRESS_STAGES).toEqual(["triggered", "references_running", "scoring", "injected"]);
  });

  it("keeps the outcome, candidate and policy vocabularies", () => {
    expect(MOA_OUTCOMES).toEqual(["success", "failure", "abandoned", "unknown", "pending"]);
    expect(MOA_CANDIDATE_STATUSES).toEqual(["ok", "failed", "timeout", "aborted"]);
    expect(MOA_POLICY_STATUSES).toEqual(["draft", "active", "archived"]);
    expect(MOA_POLICY_SOURCES).toEqual(["manual", "import_approved", "optimizer"]);
  });

  it("exposes the RPC error codes the design lists", () => {
    for (const code of [
      "VALIDATION_FAILED",
      "CONFLICT",
      "PARTIAL_FAILURE",
      "PERSIST_FAILED",
      "DB_ERROR",
      "SESSION_NOT_FOUND",
      "GROUP_NOT_FOUND",
      "GROUP_DISABLED",
    ]) {
      expect(MOA_ERROR_CODES).toContain(code);
    }
  });
});
