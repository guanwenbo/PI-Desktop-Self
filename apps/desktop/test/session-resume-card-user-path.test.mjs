import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");
const fixture = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { SessionResumeCard } from "../../apps/desktop/src/components/SessionResumeCard";

await i18n.use(initReactI18next).init({ lng: "en", keySeparator: false,
  resources: { en: { translation: flattenCatalog(catalogs.en) } },
  interpolation: { escapeValue: false } });

const listeners = new Map();
const calls = [];
/** What the stubbed main answers with; the probe replaces it per step. */
const idleState = { runId: "", phase: "idle", unsettled: false, overSelectionLimit: false, sessions: [] };
let reply = idleState;
window.piDesktop = {
  platform: "darwin",
  on(channel, listener) {
    const set = listeners.get(channel) ?? new Set();
    set.add(listener);
    listeners.set(channel, set);
    return () => set.delete(listener);
  },
  invoke(channel, payload) {
    calls.push({ channel, payload });
    const match = typeof reply === "function" ? reply(channel, payload) : reply;
    return Promise.resolve({ ok: true, data: match ?? idleState });
  },
};

const rootNode = createRoot(document.getElementById("root"));
flushSync(() => rootNode.render(React.createElement(SessionResumeCard)));

function check(condition, message) { if (!condition) throw new Error(message); }
function frame() { return new Promise((resolve) => setTimeout(resolve, 0)); }
async function settle() { await frame(); await frame(); await frame(); }
async function until(predicate, message) {
  for (let n = 0; n < 120; n += 1) {
    if (predicate()) return;
    await frame();
  }
  throw new Error(message + " body=" + document.body.textContent);
}
function emit(state) {
  for (const listener of listeners.get("pi-desktop/session/resume/event/changed") ?? []) listener(state);
}
function card() { return document.querySelector('[data-testid="session-resume-card"]'); }
function rows() { return [...document.querySelectorAll(".session-resume-row")]; }
function buttons() { return [...document.querySelectorAll(".session-resume-actions button")]; }
function button(name) { return buttons().find((item) => item.textContent.trim() === name); }
function checkbox(sessionId) {
  return document.querySelector('.session-resume-row[data-session-id="' + sessionId + '"] input');
}
function label(name) {
  return calls.filter((call) => call.channel === "pi-desktop/session/resume/" + name);
}

const pending = {
  runId: "run-1",
  phase: "pending",
  unsettled: false,
  overSelectionLimit: false,
  sessions: [
    { sessionId: "s1", title: "Fix the flaky test" },
    { sessionId: "s2", title: "Ship the release" },
  ],
};
const running = {
  ...pending,
  phase: "running",
  sessions: [{ sessionId: "s1", title: "Fix the flaky test" }],
};
const done = {
  runId: "run-1",
  phase: "done",
  unsettled: false,
  overSelectionLimit: false,
  sessions: [
    { sessionId: "s1", title: "Fix the flaky test", outcome: "resumed" },
    { sessionId: "s2", title: "Ship the release", outcome: "failed", error: "provider unavailable" },
  ],
};

window.sessionResumeProbe = async () => {
  // Nothing to decide: no surface at all.
  check(!card(), "an idle launch rendered the recovery card");

  emit(pending);
  await until(() => card(), "the offer did not render");
  // The default selection is applied by an effect, which runs after the paint.
  await settle();
  check(card().getAttribute("data-phase") === "pending", "phase is not pending");
  check(rows().length === 2, "the offer did not list both sessions");
  check(rows()[0].textContent.includes("Fix the flaky test"), "the row does not use the session title");
  check(checkbox("s1").checked && checkbox("s2").checked, "sessions are not selected by default");
  check(button("Resume all"), "a fully selected offer does not offer one action for all");
  check(button("Not now"), "the offer cannot be dismissed");

  // A partial selection has to say how many it will start.
  flushSync(() => checkbox("s2").click());
  await settle();
  check(button("Resume 1"), "a partial selection does not report what it will resume");

  // Starting reports progress on the same list, not a second surface.
  reply = running;
  flushSync(() => button("Resume 1").click());
  await until(() => card()?.getAttribute("data-phase") === "running", "progress did not render");
  check(rows().length === 1, "progress lists more rows than were started");
  check(button("Close").disabled, "a running resume can be closed before it reports");
  const start = label("resume").at(-1);
  check(start?.payload?.length === 1 && start.payload[0] === "s1", "the start did not name the selected session");

  // Outcomes replace the placeholders and retire the primary action.
  emit(done);
  await until(() => card()?.getAttribute("data-phase") === "done", "the report did not render");
  check(rows()[0].textContent.includes("Resumed"), "a resumed row does not say so");
  check(rows()[1].textContent.includes("Could not start"), "a failed row does not say so");
  check(rows()[1].querySelector(".session-resume-outcome").getAttribute("title") === "provider unavailable",
    "a failed row does not expose why");
  check(!button("Resume all") && !button("Resume 1"), "the report still offers to resume");
  check(!button("Close").disabled, "the report cannot be closed");

  reply = { runId: "", phase: "idle", unsettled: false, overSelectionLimit: false, sessions: [] };
  flushSync(() => button("Close").click());
  await until(() => !card(), "closing the report left the card on screen");
  check(label("dismiss").length === 1, "closing the report did not reach main");

  // Above the selection limit the choice collapses to all-or-nothing.
  emit({ ...pending, runId: "run-2", overSelectionLimit: true });
  await until(() => card()?.getAttribute("data-phase") === "pending", "the oversized offer did not render");
  check(!document.querySelector('.session-resume-row input'), "an oversized offer still lists per-row checkboxes");
  check(button("Resume all"), "an oversized offer does not offer to resume everything");

  // Refusing the offer is one call and clears the surface.
  reply = { runId: "", phase: "idle", unsettled: false, overSelectionLimit: false, sessions: [] };
  flushSync(() => button("Not now").click());
  await until(() => !card(), "refusing the offer left the card on screen");
  check(label("dismiss").length === 2, "refusing the offer did not reach main");

  // An unsettled launch explains the guard instead of the ordinary copy.
  emit({ ...pending, runId: "run-3", unsettled: true });
  await until(() => card(), "the unsettled offer did not render");
  check(document.getElementById("session-resume-body").textContent.includes("ended unexpectedly"),
    "an unsettled offer does not explain the crash-loop guard");

  flushSync(() => rootNode.unmount());
  return { passed: true, calls: calls.map((call) => call.channel) };
};
`;

test("the recovery card offers, starts and reports a restart resume", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-session-resume-card-"));
  try {
    // The same bundling recipe the other user-path tests use: the component is
    // built as a page, so the assertions run against the real renderer code.
    await build({
      stdin: { contents: fixture, resolveDir: join(root, "scripts/e2e"), loader: "tsx" },
      outfile: join(temp, "renderer.js"),
      bundle: true,
      platform: "browser",
      format: "esm",
      jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"' },
      alias: {
        "@pi-desktop/i18n": join(root, "packages/i18n/src"),
        "@pi-desktop/shared": join(root, "packages/shared/src"),
        react: join(root, "apps/desktop/node_modules/react"),
        "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
        i18next: join(root, "apps/desktop/node_modules/i18next"),
        "react-i18next": join(root, "apps/desktop/node_modules/react-i18next"),
      },
      nodePaths: [join(root, "apps/desktop/node_modules")],
    });
    // Module-level failures never reach console-message, so the page reports
    // them itself before the fixture is asked whether it loaded.
    await writeFile(join(temp, "index.html"),
      '<!doctype html><meta charset="utf-8"><div id="root"></div>'
      + '<script>addEventListener("error",(e)=>console.log("FIXTURE_ERROR "+(e.error?.stack??e.message)));'
      + 'addEventListener("unhandledrejection",(e)=>console.log("FIXTURE_REJECT "+(e.reason?.stack??e.reason)));</script>'
      + '<script type="module" src="renderer.js"></script>');
    await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 720, height: 520,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  win.webContents.on("console-message", (event) =>
    console.log("RENDERER " + (event?.message ?? "")));
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    console.log("SESSION_RESUME_CARD_PROBE " + JSON.stringify(await win.webContents.executeJavaScript("window.sessionResumeProbe()")));
    app.exit(0);
  } catch (error) { console.error(error?.stack ?? error); app.exit(1); }
});`);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => { output += chunk; });
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), 45_000);
    let code;
    try {
      code = await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
    } finally {
      clearTimeout(timer);
    }
    assert.equal(code, 0, output.slice(-6000));
    const line = output.split(/\r?\n/).find((item) => item.startsWith("SESSION_RESUME_CARD_PROBE "));
    assert.ok(line, output.slice(-6000));
    const result = JSON.parse(line.slice("SESSION_RESUME_CARD_PROBE ".length));
    assert.equal(result.passed, true);
    // Every main-facing call went through the documented channels.
    assert.deepEqual(
      [...new Set(result.calls)].sort(),
      [
        "pi-desktop/session/resume/dismiss",
        "pi-desktop/session/resume/get",
        "pi-desktop/session/resume/resume",
      ],
    );
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});