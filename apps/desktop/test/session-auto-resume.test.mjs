import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

const { createSessionAutoResume } = await import(
  "../electron/main/session-auto-resume.ts"
);

/**
 * The launch's only decision. These tests drive the module through a fake host
 * and a fake prompt path, so what is asserted is exactly what the recovery card
 * would show and what the host would be asked to record.
 */
function fixture(overrides = {}) {
  const state = {
    previousRun: { startedAt: 1, settledAt: 2 },
    settings: { policy: "ask" },
    candidates: [
      { sessionId: "s1", latestTurn: "interrupted", title: "Fix the flaky test" },
      { sessionId: "s2", latestTurn: "interrupted", title: "Ship the release" },
    ],
    report: null,
    ...overrides,
  };
  const calls = [];
  const starts = [];
  const published = [];
  const reports = [];
  /** The policy document the fake host would keep between launches. */
  const policyDoc = structuredClone(state.settings ?? {});
  const host = {
    async call(method, params) {
      calls.push({ method, params });
      if (method === "session.autoResume.state") return structuredClone(state);
      if (method === "session.autoResume.report") {
        reports.push(structuredClone(params.report));
        return { stored: true };
      }
      if (method === "session.autoResume.settings") return policyDoc;
      if (method === "session.autoResume.settings.set") {
        Object.assign(policyDoc, params.settings);
        return structuredClone(policyDoc);
      }
      throw new Error(`unexpected host method ${method}`);
    },
  };
  const runner = createSessionAutoResume({
    getHost: () => host,
    startTurn: async (input) => {
      starts.push(structuredClone(input));
    },
    publish: (view) => published.push(structuredClone(view)),
    log: () => {},
    now: () => new Date("2026-03-01T10:00:00.000Z"),
  });
  return { runner, state, calls, starts, published, reports, policyDoc };
}

test("the default policy offers the interrupted sessions and starts nothing", async () => {
  const { runner, starts, reports } = fixture();
  await runner.start();

  const view = runner.state();
  assert.equal(view.phase, "pending");
  assert.deepEqual(
    view.sessions.map((row) => row.title),
    ["Fix the flaky test", "Ship the release"],
  );
  // Nothing is spent before the user answers.
  assert.deepEqual(starts, []);
  assert.deepEqual(reports, []);
});

test("resuming starts each selected session with a recorded origin", async () => {
  const { runner, starts, reports } = fixture();
  await runner.start();
  await runner.resume(["s2"]);

  assert.equal(starts.length, 1);
  assert.equal(starts[0].sessionId, "s2");
  // The continuation is the same model-facing text for every session, and the
  // turn records where it came from instead of looking like user input.
  assert.match(starts[0].content, /restarted/);
  assert.equal(starts[0].origin.reason, "host-restart");
  assert.equal(starts[0].origin.resumedAt, "2026-03-01T10:00:00.000Z");

  assert.equal(runner.state().phase, "done");
  assert.equal(reports.length, 1);
  assert.deepEqual(
    reports[0].entries.map((entry) => [entry.sessionId, entry.outcome, entry.title]),
    [["s2", "resumed", "Ship the release"]],
  );
});

test("a session the card never offered cannot be resumed", async () => {
  const { runner, starts } = fixture();
  await runner.start();
  await runner.resume(["s1", "not-offered"]);
  // Only the offered one starts; the extra id is not an authority to run a turn.
  assert.deepEqual(
    starts.map((start) => start.sessionId),
    ["s1"],
  );
});

test("dismissing remembers the sessions so the next launch stays quiet", async () => {
  const { runner, reports } = fixture();
  await runner.start();
  await runner.dismiss();

  assert.equal(runner.state().phase, "idle");
  assert.deepEqual(
    reports[0].entries.map((entry) => [entry.sessionId, entry.outcome]),
    [
      ["s1", "dismissed"],
      ["s2", "dismissed"],
    ],
  );
});

test("a previous run that died early asks instead of resuming", async () => {
  // `resume` is the stored policy, but the marker shows a crash loop, so the
  // unsettled policy applies and nothing starts on its own.
  const { runner, starts } = fixture({
    previousRun: { startedAt: 1 },
    settings: { policy: "resume", unsettledPolicy: "ask" },
  });
  await runner.start();

  assert.equal(runner.state().phase, "pending");
  assert.equal(runner.state().unsettled, true);
  assert.deepEqual(starts, []);
});

test("a stored policy of resume starts the turns without a card answer", async () => {
  const { runner, starts } = fixture({ settings: { policy: "resume" } });
  await runner.start();

  assert.deepEqual(
    starts.map((start) => start.sessionId),
    ["s1", "s2"],
  );
  assert.equal(runner.state().phase, "done");
});

test("the report of the previous launch is shown once and then acknowledged", async () => {
  const report = {
    runId: "run-previous",
    startedAt: "2026-02-28T20:00:00.000Z",
    finishedAt: "2026-02-28T20:00:01.000Z",
    entries: [
      { sessionId: "s1", outcome: "resumed", at: "t", title: "Fix the flaky test" },
    ],
  };
  const { runner, reports } = fixture({ candidates: [], report });
  await runner.start();

  // Nothing is left to resume, but the restart still explains itself.
  assert.equal(runner.state().phase, "done");
  assert.equal(runner.state().runId, "run-previous");
  assert.deepEqual(
    runner.state().sessions.map((row) => [row.title, row.outcome]),
    [["Fix the flaky test", "resumed"]],
  );

  await runner.dismiss();
  assert.equal(reports[0].acknowledged, true);
  assert.equal(runner.state().phase, "idle");
});

test("an acknowledged report does not come back", async () => {
  const { runner } = fixture({
    candidates: [],
    report: {
      runId: "run-old",
      startedAt: "t",
      acknowledged: true,
      entries: [{ sessionId: "s1", outcome: "resumed", at: "t" }],
    },
  });
  await runner.start();
  assert.equal(runner.state().phase, "idle");
});

test("an unreachable host leaves the card empty instead of failing the launch", async () => {
  const published = [];
  const runner = createSessionAutoResume({
    getHost: () => null,
    startTurn: async () => {},
    publish: (view) => published.push(view),
    log: () => {},
  });
  await runner.start();
  assert.equal(runner.state().phase, "idle");
  assert.deepEqual(published, []);
});

test("a failed start is recorded as failed and does not stop the others", async () => {
  const { runner, reports } = fixture();
  const seen = [];
  const failing = createSessionAutoResume({
    getHost: () => ({
      async call(method, params) {
        if (method === "session.autoResume.state") return { settings: { policy: "resume" }, candidates: [{ sessionId: "bad", latestTurn: "interrupted" }, { sessionId: "good", latestTurn: "interrupted" }] };
        if (method === "session.autoResume.report") {
          seen.push(structuredClone(params.report));
          return { stored: true };
        }
        throw new Error("unexpected");
      },
    }),
    startTurn: async ({ sessionId }) => {
      if (sessionId === "bad") throw new Error("provider unavailable");
    },
    publish: () => {},
    log: () => {},
    now: () => new Date("2026-03-01T10:00:00.000Z"),
  });
  await failing.start();

  const entries = seen[0].entries;
  assert.deepEqual(
    entries.map((entry) => [entry.sessionId, entry.outcome, entry.error]),
    [
      ["bad", "failed", "provider unavailable"],
      ["good", "resumed", undefined],
    ],
  );
  // The fixture runner is untouched; this asserts the module has no shared
  // module-level state that another instance could inherit.
  assert.equal(runner.state().phase, "idle");
  assert.deepEqual(reports, []);
});
test("the stored policy is read without starting anything", async () => {
  const { runner, starts, calls } = fixture();
  const settings = await runner.settings();

  assert.deepEqual(settings, { policy: "ask", unsettledPolicy: "ask" });
  // A settings visit must not rotate the run marker: only the launch decides.
  assert.equal(calls.some((call) => call.method === "session.autoResume.state"), false);
  assert.deepEqual(starts, []);
});

test("an unknown policy is refused instead of coerced", async () => {
  const { runner, calls } = fixture();
  await assert.rejects(() => runner.saveSettings({ policy: "always" }), /invalid/);
  await assert.rejects(() => runner.saveSettings({}), /empty/);
  await assert.rejects(() => runner.saveSettings("resume"), /invalid/);
  // Nothing reached the host, so a typo cannot silently become `ask`.
  assert.equal(calls.some((call) => call.method === "session.autoResume.settings.set"), false);
});

test("a saved policy is what the next launch would read", async () => {
  const { runner, policyDoc } = fixture();
  const settings = await runner.saveSettings({ policy: "resume" });

  assert.deepEqual(settings, { policy: "resume", unsettledPolicy: "ask" });
  assert.equal(policyDoc.policy, "resume");
  // This launch keeps the decision it already made.
  assert.deepEqual(await runner.settings(), { policy: "resume", unsettledPolicy: "ask" });
});

test("the crash-loop policy is a second decision, saved on its own", async () => {
  const { runner, policyDoc } = fixture();
  const settings = await runner.saveSettings({ unsettledPolicy: "off" });

  // The ordinary policy is untouched by a crash-loop write.
  assert.deepEqual(settings, { policy: "ask", unsettledPolicy: "off" });
  assert.equal(policyDoc.unsettledPolicy, "off");
  // A partial write must not erase the sibling it never named.
  assert.equal(policyDoc.policy, "ask");
});

test("an unreadable policy document falls back to ask", async () => {
  const runner = createSessionAutoResume({
    getHost: () => ({
      async call(method) {
        if (method === "session.autoResume.settings") return { policy: "always" };
        throw new Error("unexpected");
      },
    }),
    startTurn: async () => {},
    publish: () => {},
    log: () => {},
  });
  assert.deepEqual(await runner.settings(), { policy: "ask", unsettledPolicy: "ask" });
});
