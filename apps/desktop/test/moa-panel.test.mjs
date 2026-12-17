/**
 * T-25 MoA insights panel (REQ-20261217-pi-moa-mode, design 6.1 / 6.3, AC-06).
 *
 * Logic layer: experience aggregate + active policy loading, structured error
 * mapping, and the confirmed rollback flow (call args, cancellation, failure
 * keys). Render layer: `MoaPanelView` through Vite SSR with the English catalog
 * so the visible aggregate, timing breakdown, policy version, rollback button
 * and failure state are asserted against real i18n text.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@pi-desktop/i18n";
import { createServer } from "vite";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const {
  MOA_PANEL_POLICY_KEY,
  confirmAndRollbackMoaPolicy,
  formatPanelCost,
  formatPanelLatency,
  formatPanelPercent,
  formatPanelPublishedAt,
  loadMoaPanel,
  moaPanelErrorKey,
  rollbackMoaPolicy,
  rollbackTargetRevision,
} = await import("../src/components/settings/moa-panel.ts");

const SUMMARY = {
  total: 20,
  successRate: 0.7321,
  avgCostUsd: 0.01234,
  p95LatencyMs: 450.4,
  timing: { tooEarly: 2, tooLate: 1, missed: 3, duplicate: 4, normal: 10 },
};

const POLICY = {
  revision: 5,
  contentHash: "sha256:abcdef0123456789",
  content: "{}",
  publishedAt: Date.UTC(2026, 11, 17, 8, 0, 0),
};

const codedError = (code, message = code) => Object.assign(new Error(message), { code });

test("loadMoaPanel returns the aggregate and the active policy", async () => {
  const queries = [];
  const policyKeys = [];
  const outcome = await loadMoaPanel(
    {
      experienceSummary: async (query) => {
        queries.push(query);
        return SUMMARY;
      },
      policyGet: async (policyKey) => {
        policyKeys.push(policyKey);
        return POLICY;
      },
      policyRollback: async () => {
        throw new Error("not called");
      },
    },
    { since: 1000, sessionId: "s1" },
  );
  assert.deepEqual(queries, [{ since: 1000, sessionId: "s1" }]);
  assert.deepEqual(policyKeys, [MOA_PANEL_POLICY_KEY]);
  assert.deepEqual(outcome, {
    ok: true,
    summary: SUMMARY,
    policy: POLICY,
    policyErrorKey: null,
  });
});

test("loadMoaPanel maps summary failures and treats a missing policy as built-in", async () => {
  const failed = await loadMoaPanel({
    experienceSummary: async () => {
      throw codedError("MOA_RPC_FAILED");
    },
    policyGet: async () => {
      throw new Error("not called");
    },
    policyRollback: async () => {
      throw new Error("not called");
    },
  });
  assert.deepEqual(failed, { ok: false, errorKey: "moa.errors.MOA_RPC_FAILED" });

  const unknown = await loadMoaPanel({
    experienceSummary: async () => {
      throw new Error("boom");
    },
    policyGet: async () => {
      throw new Error("not called");
    },
    policyRollback: async () => {
      throw new Error("not called");
    },
  });
  assert.deepEqual(unknown, { ok: false, errorKey: "moa.panel.loadFailed" });

  const noPolicy = await loadMoaPanel({
    experienceSummary: async () => SUMMARY,
    policyGet: async () => {
      throw codedError("NOT_FOUND");
    },
    policyRollback: async () => {
      throw new Error("not called");
    },
  });
  assert.equal(noPolicy.ok, true);
  assert.equal(noPolicy.policy, null);
  assert.equal(noPolicy.policyErrorKey, null);

  const policyDown = await loadMoaPanel({
    experienceSummary: async () => SUMMARY,
    policyGet: async () => {
      throw codedError("DB_ERROR");
    },
    policyRollback: async () => {
      throw new Error("not called");
    },
  });
  assert.equal(policyDown.ok, true);
  assert.deepEqual(policyDown.summary, SUMMARY);
  assert.equal(policyDown.policy, null);
  assert.equal(policyDown.policyErrorKey, "moa.errors.DB_ERROR");

  assert.deepEqual(await loadMoaPanel(undefined), {
    ok: false,
    errorKey: "moa.errors.MOA_RPC_FAILED",
  });
});

test("moaPanelErrorKey keeps known codes and the fallback for unknown ones", () => {
  assert.equal(moaPanelErrorKey(codedError("HASH_MISMATCH"), "moa.panel.x"), "moa.errors.HASH_MISMATCH");
  assert.equal(
    moaPanelErrorKey({ data: { errorCode: "REVISION_NOT_FOUND" } }, "moa.panel.x"),
    "moa.errors.REVISION_NOT_FOUND",
  );
  assert.equal(moaPanelErrorKey(new Error("x"), "moa.panel.x"), "moa.panel.x");
});

test("rollback targets the previous revision and only rev 1+ can roll back", () => {
  assert.equal(rollbackTargetRevision(POLICY), 4);
  assert.equal(rollbackTargetRevision({ ...POLICY, revision: 1 }), null);
  assert.equal(rollbackTargetRevision(null), null);
});

test("rollbackMoaPolicy calls policyRollback with the policy key and target", async () => {
  const calls = [];
  const outcome = await rollbackMoaPolicy(
    {
      experienceSummary: async () => SUMMARY,
      policyGet: async () => POLICY,
      policyRollback: async (input) => {
        calls.push(input);
        return { revision: input.targetRevision, contentHash: "sha256:old", status: "active" };
      },
    },
    MOA_PANEL_POLICY_KEY,
    4,
  );
  assert.deepEqual(calls, [{ policyKey: "consult-reference-models", targetRevision: 4 }]);
  assert.deepEqual(outcome, {
    ok: true,
    policy: { revision: 4, contentHash: "sha256:old", status: "active" },
  });
});

test("rollbackMoaPolicy maps ALREADY_ACTIVE and other failures to i18n keys", async () => {
  const already = await rollbackMoaPolicy(
    {
      experienceSummary: async () => SUMMARY,
      policyGet: async () => POLICY,
      policyRollback: async () => {
        throw codedError("ALREADY_ACTIVE");
      },
    },
    MOA_PANEL_POLICY_KEY,
    4,
  );
  assert.deepEqual(already, {
    ok: false,
    errorKey: "moa.panel.rollbackAlreadyActive",
    alreadyActive: true,
  });

  const notFound = await rollbackMoaPolicy(
    {
      experienceSummary: async () => SUMMARY,
      policyGet: async () => POLICY,
      policyRollback: async () => {
        throw codedError("REVISION_NOT_FOUND");
      },
    },
    MOA_PANEL_POLICY_KEY,
    4,
  );
  assert.deepEqual(notFound, {
    ok: false,
    errorKey: "moa.errors.REVISION_NOT_FOUND",
    alreadyActive: false,
  });

  const unknown = await rollbackMoaPolicy(
    {
      experienceSummary: async () => SUMMARY,
      policyGet: async () => POLICY,
      policyRollback: async () => {
        throw new Error("transport");
      },
    },
    MOA_PANEL_POLICY_KEY,
    4,
  );
  assert.deepEqual(unknown, {
    ok: false,
    errorKey: "moa.panel.rollbackFailed",
    alreadyActive: false,
  });
});

test("confirm flow cancels without calling RPC, and reports rollback result", async () => {
  const calls = [];
  const client = {
    experienceSummary: async () => SUMMARY,
    policyGet: async () => POLICY,
    policyRollback: async (input) => {
      calls.push(input);
      return { revision: input.targetRevision, contentHash: "sha256:old", status: "active" };
    },
  };

  const asked = [];
  const cancelled = await confirmAndRollbackMoaPolicy(client, POLICY, MOA_PANEL_POLICY_KEY, (target) => {
    asked.push(target);
    return false;
  });
  assert.deepEqual(asked, [4]);
  assert.deepEqual(cancelled, { status: "cancelled" });
  assert.equal(calls.length, 0);

  const confirmed = await confirmAndRollbackMoaPolicy(
    client,
    POLICY,
    MOA_PANEL_POLICY_KEY,
    () => true,
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(confirmed, {
    status: "rolled_back",
    policy: { revision: 4, contentHash: "sha256:old", status: "active" },
    toastKey: "moa.panel.rollbackDone",
  });
});

test("number and date formatting helpers", () => {
  assert.equal(formatPanelPercent(0.7321), "73.2");
  assert.equal(formatPanelPercent(1), "100");
  assert.equal(formatPanelCost(0.01234), "0.0123");
  assert.equal(formatPanelLatency(450.4), "450");
  assert.equal(formatPanelPublishedAt(POLICY.publishedAt), "2026-12-17");
  assert.equal(formatPanelPublishedAt(null), "");
});

async function withView(t) {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  t.after(() => server.close());
  const { MoaPanelView } = await server.ssrLoadModule(
    "/src/components/settings/MoaPanelView.tsx",
  );
  const i18n = createInstance();
  await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } } });
  const render = (props) =>
    renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(MoaPanelView, {
          loading: false,
          errorKey: null,
          summary: null,
          policy: null,
          policyErrorKey: null,
          rollingBack: false,
          rollbackErrorKey: null,
          rollbackTarget: null,
          onRetry: () => {},
          onRollback: () => {},
          ...props,
        }),
      ),
    );
  return { render };
}

test("MoaPanelView renders the aggregate, timing classes, policy and rollback button", async (t) => {
  const { render } = await withView(t);
  const html = render({
    summary: SUMMARY,
    policy: POLICY,
    rollbackTarget: rollbackTargetRevision(POLICY),
  });

  assert.match(html, /MoA insights/);
  assert.match(html, /73\.2%/);
  assert.match(html, /\$0\.0123 per consultation/);
  assert.match(html, /450 ms/);
  assert.match(html, />20</);
  for (const label of ["Too early", "Too late", "Missed", "Repeated", "Right moment"]) {
    assert.ok(html.includes(label), `missing timing label: ${label}`);
  }
  assert.match(html, /Version 5/);
  assert.ok(html.includes(POLICY.contentHash));
  assert.match(html, /Published 2026-12-17/);
  assert.match(html, /Roll back to version 4/);
  assert.doesNotMatch(html, /Couldn&#x27;t load the MoA insights/);
});

test("MoaPanelView shows the empty state and built-in policy", async (t) => {
  const { render } = await withView(t);
  const html = render({
    summary: { ...SUMMARY, total: 0, successRate: 0, avgCostUsd: null, p95LatencyMs: 0 },
    policy: null,
  });
  assert.match(html, /No consultation has been recorded yet\./);
  assert.match(html, /Using the built-in policy/);
  assert.doesNotMatch(html, /Roll back to version/);
});

test("MoaPanelView shows the error state with retry and rollback failure alert", async (t) => {
  const { render } = await withView(t);
  const failed = render({ errorKey: "moa.errors.MOA_RPC_FAILED", summary: null });
  assert.match(failed, /role="alert"/);
  assert.match(failed, /The local service didn&#x27;t answer\./);
  assert.match(failed, /Try again/);

  const loading = render({ loading: true, summary: null });
  assert.match(loading, /aria-busy="true"/);

  const rollbackFailed = render({
    summary: SUMMARY,
    policy: POLICY,
    rollbackTarget: rollbackTargetRevision(POLICY),
    rollbackErrorKey: "moa.panel.rollbackFailed",
  });
  assert.match(rollbackFailed, /role="alert"/);
  assert.match(rollbackFailed, /Couldn&#x27;t roll back the consultation policy\./);
});

test("MoaPanel rollback claims its own sequence and clears rollingBack on a stale early return (CR1-12)", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(
    fileURLToPath(new URL("../src/components/settings/MoaPanel.tsx", import.meta.url)),
    "utf8",
  );
  const rollbackBody = source.slice(
    source.indexOf("const rollback = async"),
    source.indexOf("return (\n    <MoaPanelView"),
  );
  assert.notEqual(rollbackBody, "", "rollback handler should be present");
  // The rollback claims a new seq (++requestSeq) so a concurrent reload can
  // invalidate it, and the stale early return clears the in-flight flag.
  assert.match(rollbackBody, /const seq = \+\+requestSeq\.current;/);
  assert.match(
    rollbackBody,
    /if \(requestSeq\.current !== seq\) \{\s*setRollingBack\(false\);\s*return;\s*\}/,
  );
});
