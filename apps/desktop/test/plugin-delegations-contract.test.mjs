import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
const LOCALES = ["en", "zh-CN", "zh-TW", "de", "es", "fr", "ko", "pt-BR", "tr"];

test("delegation channels are allowlisted and gated by their own grant", () => {
  const source = read("apps/desktop/electron/main/plugin-runtime.ts");
  const allowlist = source.slice(
    source.indexOf("const HOST_API_ALLOWLIST = new Set(["),
    source.indexOf("]);", source.indexOf("const HOST_API_ALLOWLIST = new Set([")),
  );
  assert.match(allowlist, /"delegations\.list",/);
  assert.match(allowlist, /"delegations\.get",/);

  // The grant must be its own string: `session.read` widening into watching
  // subagents would hand every existing install a capability it never agreed to.
  assert.match(source, /const DELEGATION_PERMISSION = "session\.read\.delegations";/);
  const listCase = source.slice(
    source.indexOf('case "delegations.list": {'),
    source.indexOf('case "delegations.get": {'),
  );
  assert.match(listCase, /this\.assertPermission\(loaded, DELEGATION_PERMISSION\)/);
  const getCase = source.slice(
    source.indexOf('case "delegations.get": {'),
    source.indexOf('case "session.get": {'),
  );
  assert.match(getCase, /this\.assertPermission\(loaded, DELEGATION_PERMISSION\)/);
  // Input is validated, and the step window is bounded on the host, not only in
  // the SDK.
  assert.match(source, /stepLimit = Number\.isInteger\(record\.stepLimit\)/);
  assert.match(source, /Math\.min\(Math\.max\(Number\(record\.stepLimit\), 1\), 50\)/);
});

test("delegation events are addressed to grant holders only", () => {
  const source = read("apps/desktop/electron/main/plugin-runtime.ts");
  const method = source.slice(
    source.indexOf("broadcastDelegationEvent(event: string, payload: unknown): void {"),
    source.indexOf("broadcastEvent(event: string, args: unknown[] = []"),
  );
  assert.match(method, /loaded\.permissions\?\.has\(DELEGATION_PERMISSION\)/);
  assert.match(method, /this\.broadcastEvent\(event, \[payload\], \(pluginId\) => entitled\.has\(pluginId\)\)/);

  // The runtime's stream is forwarded without entering the AgentEvent contract
  // the renderer consumes.
  const sidecar = read("apps/desktop/electron/main/runtime/sidecar.ts");
  assert.match(sidecar, /if \(method === "agent\.delegation"\) \{/);
  assert.match(sidecar, /plugins\.broadcastDelegationEvent\(event\.kind, event\)/);
});

test("the plugin process can reach the two channels", () => {
  const host = read("apps/desktop/electron/main/plugin-host-process.mjs");
  const api = host.slice(host.indexOf("delegations: {"), host.indexOf("events: {"));
  assert.match(api, /call\("delegations\.list", \[input \?\? \{\}\]\)/);
  assert.match(api, /call\("delegations\.get", \[input \?\? \{\}\]\)/);
});

test("the permission is declared everywhere a grant has to be declared", () => {
  const sdk = read("packages/plugin-sdk/src/index.ts");
  assert.match(sdk, /"session\.read\.delegations",/);
  assert.match(sdk, /delegations: \{\n    list: \(input: \{ sessionId: string \}\)/);

  const devkit = read("packages/plugin-devkit/src/check.ts");
  assert.match(devkit, /"session\.read\.delegations",/);

  const risk = read("apps/desktop/src/features/plugins/model.ts");
  assert.match(risk, /"session\.read\.delegations": "high",/);

  // The consent copy ships in every locale: an unknown permission falls back to
  // the raw key in the install dialog.
  for (const locale of LOCALES) {
    const catalog = read(`packages/i18n/src/locales/${locale}/index.ts`);
    assert.match(
      catalog,
      /"session\.read\.delegations":/,
      `${locale} is missing the permission label`,
    );
    assert.equal(
      (catalog.match(/"session\.read\.delegations":/g) ?? []).length,
      2,
      `${locale} must carry both the label and the help text`,
    );
  }
});