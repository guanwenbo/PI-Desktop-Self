import assert from "node:assert/strict";
import test from "node:test";

import { assertStageBudget } from "./stage-budget.mjs";

test("passes when every planned stage reported", () => {
  assert.doesNotThrow(() =>
    assertStageBudget({
      planned: ["a", "b"],
      results: [
        { id: "a", ok: true },
        { id: "b", ok: true },
      ],
    }),
  );
});

test("fails when a planned stage never reported", () => {
  assert.throws(
    () =>
      assertStageBudget({
        planned: ["a", "b"],
        results: [{ id: "a", ok: true }],
      }),
    /planned stage\(s\) never reported: b/,
  );
});

test("allows a declared skip and rejects an undeclared one", () => {
  assert.doesNotThrow(() =>
    assertStageBudget({
      planned: ["live"],
      results: [{ id: "live", ok: true, skipped: true }],
      allowSkipped: ["live"],
    }),
  );
  assert.throws(
    () =>
      assertStageBudget({
        planned: ["live"],
        results: [{ id: "live", ok: true, skipped: true }],
      }),
    /skipped without being declared/,
  );
});

test("ignores finer-grained extra records", () => {
  assert.doesNotThrow(() =>
    assertStageBudget({
      planned: ["stage"],
      results: [
        { id: "stage", ok: true },
        { id: "stage-sub-check", ok: true },
      ],
    }),
  );
});
