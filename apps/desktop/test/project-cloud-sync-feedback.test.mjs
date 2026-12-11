import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// The menu's push and pull used to say nothing until the run finished, so a
// first push of a real project looked like a dead click for minutes. These
// checks pin what fixed it: the click is acknowledged before the work starts,
// the project's own row shows the run while it lasts, and both are taken down
// again on every exit.

const sidebar = readFileSync(new URL("../src/components/Sidebar.tsx", import.meta.url), "utf8");
const sessionsCss = readFileSync(
  new URL("../src/styles/sessions.css", import.meta.url),
  "utf8",
);
const en = readFileSync(
  new URL("../../../packages/i18n/src/locales/en/index.ts", import.meta.url),
  "utf8",
);
const zh = readFileSync(
  new URL("../../../packages/i18n/src/locales/zh-CN/index.ts", import.meta.url),
  "utf8",
);

function menuSyncBlock() {
  const start = sidebar.indexOf("const syncProjectCloudNow = async");
  assert.ok(start >= 0, "syncProjectCloudNow not found");
  const end = sidebar.indexOf("const projectMenuContent", start);
  assert.ok(end > start, "syncProjectCloudNow end not found");
  return sidebar.slice(start, end);
}

test("the menu acknowledges a push before it starts working", () => {
  const block = menuSyncBlock();
  const pending = block.indexOf("fileSyncMenuPushing");
  const work = block.indexOf("await syncProjectCloud(");
  assert.ok(pending >= 0, "no pending toast is shown");
  assert.ok(work >= 0, "syncProjectCloud is not called");
  assert.ok(pending < work, "the pending toast must be created before the run starts");
  assert.ok(
    block.includes("{ duration: 0, sound: false }"),
    "the pending toast has to stay up until the run ends",
  );
});

test("the project row shows the run while it is in flight", () => {
  const block = menuSyncBlock();
  const flagged = block.indexOf("{ ...current, [entry.path]: direction }");
  const work = block.indexOf("await syncProjectCloud(");
  const finallyIndex = block.indexOf("} finally {");
  const cleared = block.indexOf("delete next[entry.path]");
  assert.ok(flagged >= 0, "the row indicator is never turned on");
  assert.ok(flagged < work, "the row has to show the run before it starts");
  assert.ok(cleared > finallyIndex, "the row indicator has to clear when the run ends");
  assert.ok(
    sidebar.includes('className="sidebar-project-syncing"'),
    "the row never renders the indicator",
  );
});

test("the pending toast and the row indicator are released on every exit", () => {
  const block = menuSyncBlock();
  const finallyIndex = block.indexOf("} finally {");
  assert.ok(finallyIndex >= 0, "cleanup must sit in a finally block");
  assert.ok(
    block.indexOf("dismissToast(pending)") > finallyIndex,
    "the pending toast must be dismissed inside that finally block",
  );
  assert.ok(
    block.indexOf("cloudSyncInFlightRef.current.delete(") > finallyIndex,
    "the in-flight guard has to be released too",
  );
});

test("the indicator is a spinner that keeps its colour from the theme", () => {
  const rule = sessionsCss.match(/\.sidebar-project-syncing\s*\{[^}]*\}/)?.[0] ?? "";
  assert.ok(rule.includes("var(--ds-accent)"), "the spinner must use a theme token");
  assert.ok(rule.includes("animation: spin"), "the spinner must actually spin");
  assert.ok(
    sessionsCss.includes("@media (prefers-reduced-motion: reduce)"),
    "reduced motion must be honoured",
  );
});

test("both locales say what is happening while it happens", () => {
  for (const [name, source] of [
    ["en", en],
    ["zh-CN", zh],
  ]) {
    assert.ok(source.includes("fileSyncMenuPushing:"), `${name} is missing fileSyncMenuPushing`);
    assert.ok(source.includes("fileSyncMenuPulling:"), `${name} is missing fileSyncMenuPulling`);
  }
});