import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  failureFor,
  reportedCount,
  scopesOf,
} from "../src/lib/project-cloud-sync-rules.ts";

test("only the scopes still ticked are synchronized", () => {
  const payload = {
    roots: [
      { relScope: "", enabled: true },
      { relScope: "docs", enabled: false },
      { relScope: "src/app" },
    ],
  };
  assert.deepEqual(scopesOf(payload), ["", "src/app"]);
});

test("a malformed roots payload is empty rather than fatal", () => {
  assert.deepEqual(scopesOf(null), []);
  assert.deepEqual(scopesOf(undefined), []);
  assert.deepEqual(scopesOf({ roots: "nope" }), []);
  assert.deepEqual(scopesOf({}), []);
});

test("locked, unconfigured and conflicting runs each get their own reason", () => {
  assert.equal(failureFor("CONFIG_SYNC_LOCKED: backup vault is locked"), "locked");
  assert.equal(failureFor("CONFIG_SYNC_INVALID: sync is not configured"), "notConfigured");
  assert.equal(
    failureFor("SYNC_WORKSPACE_CONFLICT: every conflicting path needs a decision before this run"),
    "conflict",
  );
  // Anything else is shown verbatim rather than being labelled a known case.
  assert.equal(failureFor("SYNC_WORKSPACE_CAS_LOST: manifest moved"), null);
  assert.equal(failureFor("network unreachable"), null);
});

test("counts come from the arrays the host reports", () => {
  assert.equal(reportedCount({ pushed: ["a", "b"], pulled: [] }, "pushed"), 2);
  assert.equal(reportedCount({ pushed: ["a"] }, "pulled"), 0);
  assert.equal(reportedCount(undefined, "pushed"), 0);
  assert.equal(reportedCount({ pushed: "a" }, "pushed"), 0);
});

test("the project menu offers push and pull under one cloud-sync group", async () => {
  const source = await readFile(new URL("../src/components/Sidebar.tsx", import.meta.url), "utf8");
  assert.match(source, /id: "project-cloud-sync"/);
  assert.match(source, /id: "project-cloud-push"/);
  assert.match(source, /id: "project-cloud-pull"/);
  assert.match(source, /syncProjectCloudNow\(entry, "push"\)/);
  assert.match(source, /syncProjectCloudNow\(entry, "pull"\)/);
  // The menu must route conflicts to the panel instead of deciding for the user.
  assert.match(source, /fileSyncMenuConflict/);
});