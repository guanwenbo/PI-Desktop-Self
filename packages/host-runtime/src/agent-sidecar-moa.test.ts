import { afterEach, describe, expect, it } from "vitest";
import { AgentSidecar, collectVendorAuthBindings } from "./agent-sidecar.js";

describe("collectVendorAuthBindings", () => {
  it("binds OAuth rows for the session, subagents, strategy reference and every MoA route", () => {
    const bindings = collectVendorAuthBindings({
      provider: { id: "p-main", authKind: "oauth" },
      subagentProviders: {
        pinned: { id: "p-sub", authKind: "oauth" },
        keyed: { id: "p-sub-key", authKind: "api_key" },
      },
      strategyReference: { id: "p-strategy", authKind: "oauth" },
      moa: {
        providers: {
          primary: { id: "p-main", authKind: "oauth" },
          "ref-a": { id: "p-ref-a", authKind: "oauth" },
          "ref-b": { id: "p-ref-b", authKind: "api_key" },
          "ref-c": { id: "p-ref-c", authKind: "none" },
        },
        decisionProvider: { id: "p-decision", authKind: "oauth" },
      },
    });
    expect(bindings).toEqual([
      { providerId: "p-main" },
      { providerId: "p-sub" },
      { providerId: "p-strategy" },
      { providerId: "p-ref-a" },
      { providerId: "p-decision" },
    ]);
  });

  it("dedupes shared provider rows and ignores missing or malformed entries", () => {
    const bindings = collectVendorAuthBindings({
      provider: { id: " p-shared ", authKind: "oauth" },
      subagentProviders: [{ id: "p-shared", authKind: "oauth" }, null, undefined, { authKind: "oauth" }],
      moa: {
        providers: {
          primary: { id: "p-shared", authKind: "oauth" },
          reference: null,
          broken: "not-a-row" as unknown as { id?: unknown; authKind?: unknown },
        },
        decisionProvider: { id: "   ", authKind: "oauth" },
      },
    });
    expect(bindings).toEqual([{ providerId: "p-shared" }]);
  });

  it("returns an empty set when no vendor-account row is present", () => {
    expect(collectVendorAuthBindings({})).toEqual([]);
    expect(
      collectVendorAuthBindings({
        provider: { id: "p-key", authKind: "api_key" },
        moa: null,
      }),
    ).toEqual([]);
  });
});

// Real stdio boundary: the sidecar asks the host for vendor auth through the
// allowlisted `provider.resolveAuth` proxy; the host answers only for rows in
// the session's current binding set.
const FAKE_SIDECAR = `
  const rl = require('node:readline').createInterface({ input: process.stdin });
  const pending = new Map();
  let nextId = 1;
  rl.on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.id !== undefined && msg.method === undefined) {
      const done = pending.get(msg.id);
      if (done) { pending.delete(msg.id); done(msg); }
      return;
    }
    if (msg.method === 'probe') {
      const id = 'auth-' + nextId++;
      pending.set(id, (reply) => {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: reply.error ? { error: reply.error } : { result: reply.result },
        }) + '\\n');
      });
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'host.proxy',
        params: { method: 'provider.resolveAuth', params: msg.params },
      }) + '\\n');
    }
  });
`;

const sidecars: AgentSidecar[] = [];
afterEach(async () => {
  await Promise.all(sidecars.splice(0).map((sidecar) => sidecar.dispose()));
});

function startSidecar() {
  const sidecar = new AgentSidecar({
    launch: { command: process.execPath, args: ["-e", FAKE_SIDECAR] },
    onStderr: () => {},
  });
  sidecars.push(sidecar);
  sidecar.setVendorAuthResolver(async ({ sessionId, providerId }) => ({
    apiKey: `${sessionId}:${providerId}`,
  }));
  return sidecar;
}

describe("MoA vendor-auth bindings over the sidecar boundary", () => {
  it("resolves every MoA OAuth row and rewrites the full set on the next launch", async () => {
    const sidecar = startSidecar();
    const sessionId = "session-moa";
    const providerRow = { id: "p-main", authKind: "oauth" };
    const referenceRow = { id: "p-ref-a", authKind: "oauth" };
    const decisionRow = { id: "p-decision", authKind: "oauth" };
    const keyedRow = { id: "p-key", authKind: "api_key" };

    const firstLaunch = collectVendorAuthBindings({
      provider: providerRow,
      moa: {
        providers: {
          primary: providerRow,
          "ref-a": referenceRow,
          "ref-b": keyedRow,
        },
        decisionProvider: decisionRow,
      },
    });
    sidecar.setVendorAuthBindings(sessionId, firstLaunch);

    for (const providerId of ["p-main", "p-ref-a", "p-decision"]) {
      expect(
        await sidecar.call("probe", { sessionId, providerId }),
        providerId,
      ).toEqual({ result: { apiKey: `${sessionId}:${providerId}` } });
    }
    // API-key rows are never vendor-auth bindings.
    const keyed = (await sidecar.call("probe", { sessionId, providerId: "p-key" })) as {
      error?: { data?: { errorCode?: string } };
    };
    expect(keyed.error?.data?.errorCode).toBe("PROVIDER_NOT_BOUND");

    // A later launch drops the reference route from the model group: the full
    // set is rewritten, so the dropped route stops resolving immediately.
    sidecar.setVendorAuthBindings(
      sessionId,
      collectVendorAuthBindings({
        provider: providerRow,
        moa: {
          providers: { primary: providerRow },
          decisionProvider: decisionRow,
        },
      }),
    );
    const dropped = (await sidecar.call("probe", { sessionId, providerId: "p-ref-a" })) as {
      error?: { data?: { errorCode?: string } };
    };
    expect(dropped.error?.data?.errorCode).toBe("PROVIDER_NOT_BOUND");
    expect(
      await sidecar.call("probe", { sessionId, providerId: "p-decision" }),
    ).toEqual({ result: { apiKey: `${sessionId}:p-decision` } });
  });
});
