import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { resolveSessionMoaLaunch } = await import(
  "../electron/main/runtime/session-moa.ts"
);

test("image-only MoA primary disables MoA so launch falls back to the session model", async () => {
  const warnings = [];
  const moa = await resolveSessionMoaLaunch({
    sessionId: "s1",
    session: {},
    settings: {
      moa: {
        modelGroups: [
          {
            id: "g1",
            name: "Group",
            enabled: true,
            routes: [
              {
                id: "r1",
                providerId: "p1",
                modelId: "gpt-image-1",
                enabled: true,
              },
            ],
          },
        ],
        defaultGroupId: "g1",
        revision: 1,
      },
      imageGeneration: { providerId: "p1", modelId: "gpt-image-1" },
    },
    primary: { providerId: "main", modelId: "main-model" },
    providers: [
      {
        id: "p1",
        name: "Provider",
        enabled: true,
        authKind: "none",
        apiStyle: "chat_completions",
        baseUrl: "http://127.0.0.1:1/v1",
        models: [],
        defaultModelId: "gpt-image-1",
      },
    ],
    getSecret: async () => undefined,
    vendorBindingFor: async () => undefined,
    bindingForModel: () => undefined,
    modelsDevCatalog: { findModel: () => undefined },
    warn: (message, data) => warnings.push({ message, data }),
  });

  assert.equal(moa, undefined);
  assert.ok(
    warnings.some((entry) => entry.message.includes("image-only")),
    JSON.stringify(warnings),
  );
});
