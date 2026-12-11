import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// The menu's push and pull used to say nothing until the run finished, so a
// first push of a real project looked like a dead click for minutes. These
// checks pin the two properties that fixed it: the click is acknowledged
// before the work starts, and the acknowledgement is always taken down.

const sidebar = readFileSync(new URL("../src/components/Sidebar.tsx", import.meta.url), "utf8");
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

test("the pending toast is dismissed on every exit, including a throw", () => {
  const block = menuSyncBlock();
  assert.ok(block.includes("dismissToast(pending)"), "the pending toast is never dismissed");
  const finallyIndex = block.indexOf("} finally {");
  const dismissIndex = block.indexOf("dismissToast(pending)");
  assert.ok(finallyIndex >= 0, "dismissal must sit in a finally block");
  assert.ok(dismissIndex > finallyIndex, "dismissal must sit inside that finally block");
  assert.ok(
    block.includes("cloudSyncInFlightRef.current.delete("),
    "the in-flight guard has to be released too",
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