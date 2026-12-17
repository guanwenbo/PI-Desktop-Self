/**
 * Offline stub model + host harness for the MoA evaluation scripts
 * (REQ-20261217-pi-moa-mode, T-29, design 6.1 / 6.4 / section 7).
 *
 * CI regressions must never call a paid provider. In stub mode the eval
 * scripts inject a deterministic OpenAI-compatible model server bound to
 * 127.0.0.1 and an in-process host stub, then run the REAL runtime (including
 * the new MoA bridge: verifier -> reference routes -> decision scoring ->
 * request-only injection) against them.
 *
 * The stub only fakes the provider wire boundary and host RPC persistence. All
 * objective gates (`node --test`, `cargo test`, the site gate) still run on the
 * files the real runtime wrote.
 *
 * Every URL accepted here is asserted to be `http://127.0.0.1` so a stub run
 * can never leak a request to a remote endpoint.
 */

import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, resolve, sep } from "node:path";

export const STUB_HOST = "127.0.0.1";
export const STUB_API_KEY = "stub-key";

export const STUB_MODELS = {
  primary: "stub-primary",
  reference: "stub-reference",
  decision: "stub-decision",
};

/** Reject any endpoint that is not the local loopback stub. */
export function assertLocalUrl(value, label = "endpoint") {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${label} is not a valid URL: ${value}`);
  }
  if (parsed.protocol !== "http:" || parsed.hostname !== STUB_HOST) {
    throw new Error(`${label} must be http://${STUB_HOST} (got ${value})`);
  }
  return parsed;
}

const STUB_PROVIDER_SPECS = {
  primary: { id: "stub-primary-provider", name: "Stub primary", modelId: STUB_MODELS.primary },
  reference: { id: "stub-reference-provider", name: "Stub reference", modelId: STUB_MODELS.reference },
  decision: { id: "stub-decision-provider", name: "Stub decision", modelId: STUB_MODELS.decision },
};

/** RuntimeProviderConfig for one stub model kind. */
export function stubProviderConfig(kind, baseUrl) {
  const spec = STUB_PROVIDER_SPECS[kind];
  if (!spec) throw new Error(`unknown stub model kind: ${kind}`);
  assertLocalUrl(baseUrl, `${kind} stub baseUrl`);
  return {
    id: spec.id,
    name: spec.name,
    baseUrl,
    modelId: spec.modelId,
    apiKey: STUB_API_KEY,
    authKind: "api_key_and_base_url",
    apiStyle: "chat_completions",
    supportsReasoning: false,
    supportedThinkingLevels: ["off"],
  };
}

/** Resolved-model shapes matching the `resolveProvider()` output used by the eval scripts. */
export function stubModels(baseUrl) {
  const resolved = (kind) => {
    const provider = stubProviderConfig(kind, baseUrl);
    return { provider, apiKey: STUB_API_KEY, modelId: provider.modelId };
  };
  return { main: resolved("primary"), reference: resolved("reference"), judge: resolved("decision") };
}

function runtimeProviderConfig(resolved, { stub }) {
  const provider = resolved.provider;
  const baseUrl = provider.baseUrl;
  if (stub) assertLocalUrl(baseUrl, `stub provider ${provider.id}`);
  return {
    id: provider.id,
    name: provider.name,
    baseUrl,
    modelId: resolved.modelId,
    apiKey: resolved.apiKey,
    authKind: provider.authKind ?? "api_key_and_base_url",
    apiStyle: provider.apiStyle ?? "chat_completions",
    supportsReasoning: provider.supportsReasoning ?? false,
    supportedThinkingLevels: provider.supportedThinkingLevels ?? ["off"],
    ...(provider.modelConfig ? { modelConfig: provider.modelConfig } : {}),
    ...(provider.headers ? { headers: provider.headers } : {}),
  };
}

/**
 * Build the `RuntimeOptions.moa` payload the eval adaptive arm hands to the
 * runtime (same contract the sidecar launch params resolve to). The first
 * enabled route is the primary model, every other route is a reference model;
 * the judge acts as the explicit decision model.
 */
export function buildRuntimeMoaConfig({
  primary,
  references,
  decision,
  verifierInterval = 1,
  revision = 1,
  groupId = "moa-eval-group",
  stub = false,
}) {
  if (!primary) throw new Error("buildRuntimeMoaConfig requires a primary model");
  const primaryConfig = runtimeProviderConfig(primary, { stub });
  const routes = [
    {
      id: "primary",
      providerId: primaryConfig.id,
      modelId: primaryConfig.modelId,
      thinkingLevel: "off",
    },
  ];
  const providers = { primary: primaryConfig };
  (references ?? []).forEach((reference, index) => {
    const config = runtimeProviderConfig(reference, { stub });
    const routeId = `reference-${index + 1}`;
    routes.push({
      id: routeId,
      providerId: config.id,
      modelId: config.modelId,
      thinkingLevel: "off",
    });
    providers[routeId] = config;
  });
  const decisionResolved = decision ?? primary;
  const decisionConfig = runtimeProviderConfig(decisionResolved, { stub });
  return {
    revision,
    group: {
      id: groupId,
      name: "MoA eval group",
      routes,
    },
    providers,
    decisionModel: {
      mode: "explicit",
      providerId: decisionConfig.id,
      modelId: decisionConfig.modelId,
      thinkingLevel: "off",
    },
    decisionProvider: decisionConfig,
    thresholds: { executionScoreThreshold: 0.5, proposalScoreThreshold: 0.7 },
    verifier: { interval: verifierInterval },
  };
}

function messageText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (typeof part === "string" ? part : typeof part?.text === "string" ? part.text : ""))
    .join("");
}

function requestPrompt(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const system = messages
    .filter((message) => message.role === "system" || message.role === "developer")
    .map((message) => messageText(message.content))
    .join("\n");
  const rest = messages
    .filter((message) => message.role !== "system" && message.role !== "developer")
    .map((message) => messageText(message.content))
    .join("\n");
  return { system, rest, full: `${system}\n${rest}`, messages };
}

function scoringReply(full) {
  const routeIds = [...full.matchAll(/routeId:\s*([^\s]+)/g)].map((match) => match[1]);
  const unique = [...new Set(routeIds)];
  const scores = (unique.length ? unique : ["reference-1"]).map((routeId) => ({
    routeId,
    executionScore: 0.9,
    proposalScore: 0.9,
    reason: "stub candidate addresses the failing check",
  }));
  return JSON.stringify({ scores });
}

/**
 * Start the loopback stub model server. It speaks the OpenAI chat-completions
 * wire protocol (both SSE and non-stream JSON):
 * - `stub-primary` drives the real runtime agent loop by emitting `Write`
 *   tool calls for the task's fix set, then a final assistant message;
 * - `stub-reference` returns the task's proposal text for MoA reference calls;
 * - `stub-decision` answers the MoA verifier / scoring prompts with the JSON
 *   contract they expect and otherwise acts as the replay judge ("0.95").
 */
export async function startStubModelServer({ task = null } = {}) {
  let currentTask = task;
  let callSerial = 0;
  const pendingToolCalls = new Map();
  const hosts = [];
  const hostViolations = [];

  const stats = () => ({
    requests: 0,
    primary: 0,
    reference: 0,
    decision: 0,
    verifier: 0,
    scoring: 0,
    judge: 0,
    sawMoaInjection: false,
  });
  let counters = stats();

  function resetStats() {
    counters = stats();
  }

  function setTask(next) {
    currentTask = next;
  }

  function resetPending() {
    pendingToolCalls.clear();
  }

  function replyFor(body) {
    const model = String(body.model ?? "");
    const prompt = requestPrompt(body);
    if (model === STUB_MODELS.reference) {
      counters.reference += 1;
      return { text: currentTask?.proposal ?? "Fix the failing implementation in the workspace." };
    }
    if (model === STUB_MODELS.decision) {
      if (/MoA verifier/i.test(prompt.full) || prompt.rest.includes("needs a second opinion")) {
        counters.verifier += 1;
        return {
          text: JSON.stringify({
            trigger: true,
            reason: "no_progress",
            rationale: "stub verifier: the failing check needs a reference proposal",
          }),
        };
      }
      if (
        /MoA decision model/i.test(prompt.full) ||
        prompt.rest.includes("Score each candidate proposal")
      ) {
        counters.scoring += 1;
        return { text: scoringReply(prompt.full) };
      }
      counters.judge += 1;
      return { text: "0.95" };
    }
    // Everything else is the primary agent model.
    counters.primary += 1;
    if (/Candidate approaches from MoA|\[MoA#\d+\]/.test(prompt.rest)) {
      counters.sawMoaInjection = true;
    }
    const fixes = currentTask?.fixes ?? [];
    const toolResults = prompt.messages.filter((message) => message.role === "tool").length;
    if (toolResults < fixes.length) {
      const fix = fixes[toolResults];
      const id = `stub-tool-${++callSerial}`;
      pendingToolCalls.set(id, fix.path);
      return {
        toolCall: {
          id,
          name: "Write",
          arguments: JSON.stringify({ path: fix.path, content: fix.content }),
        },
      };
    }
    return { text: "Implemented the fix and verified the workspace." };
  }

  function sendSse(res, model, reply) {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "close" });
    const id = `stub-${++callSerial}`;
    const base = { id, object: "chat.completion.chunk", created: 1, model };
    const emit = (choices, extra = {}) =>
      res.write(`data: ${JSON.stringify({ ...base, choices, ...extra })}\n\n`);
    if (reply.toolCall) {
      emit([
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: reply.toolCall.id,
                type: "function",
                function: { name: reply.toolCall.name, arguments: reply.toolCall.arguments },
              },
            ],
          },
          finish_reason: null,
        },
      ]);
      emit([{ index: 0, delta: {}, finish_reason: "tool_calls" }], {
        usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
      });
    } else {
      emit([{ index: 0, delta: { role: "assistant", content: reply.text }, finish_reason: null }]);
      emit([{ index: 0, delta: {}, finish_reason: "stop" }], {
        usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
      });
    }
    res.end("data: [DONE]\n\n");
  }

  function sendJson(res, model, reply) {
    const message = reply.toolCall
      ? {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: reply.toolCall.id,
              type: "function",
              function: { name: reply.toolCall.name, arguments: reply.toolCall.arguments },
            },
          ],
        }
      : { role: "assistant", content: reply.text };
    res.writeHead(200, { "content-type": "application/json", connection: "close" });
    res.end(
      JSON.stringify({
        id: `stub-${++callSerial}`,
        object: "chat.completion",
        created: 1,
        model,
        choices: [{ index: 0, message, finish_reason: reply.toolCall ? "tool_calls" : "stop" }],
        usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
      }),
    );
  }

  const server = createServer(async (req, res) => {
    try {
      const host = String(req.headers.host ?? "");
      hosts.push(host);
      if (!host.startsWith(`${STUB_HOST}:`)) {
        hostViolations.push(host);
        res.writeHead(403);
        res.end("non-local host");
        return;
      }
      const target = String(req.url ?? "");
      if (req.method === "GET" && target.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: Object.values(STUB_MODELS).map((id) => ({ id, object: "model" })) }));
        return;
      }
      if (req.method !== "POST" || !target.endsWith("/chat/completions")) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      counters.requests += 1;
      const reply = replyFor(body);
      if (body.stream === true) sendSse(res, String(body.model ?? ""), reply);
      else sendJson(res, String(body.model ?? ""), reply);
    } catch (error) {
      if (process.env.MOA_EVAL_DEBUG) console.error("[stub] handler error", error);
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: String(error?.message ?? error) } }));
    }
  });

  server.listen(0, STUB_HOST);
  await once(server, "listening");
  const { port } = server.address();
  const baseUrl = `http://${STUB_HOST}:${port}/v1`;

  return {
    baseUrl,
    port,
    get stats() {
      return counters;
    },
    hosts,
    hostViolations,
    setTask,
    resetStats,
    resetPending,
    /** Assert every observed request landed on the loopback stub. */
    assertLocalTraffic() {
      if (hostViolations.length > 0) {
        throw new Error(`stub saw non-local host headers: ${hostViolations.join(", ")}`);
      }
      if (hosts.some((host) => !host.startsWith(`${STUB_HOST}:`))) {
        throw new Error(`stub recorded a non-local request: ${hosts.join(", ")}`);
      }
      assertLocalUrl(baseUrl, "stub baseUrl");
    },
    close() {
      return new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
    },
  };
}

/**
 * In-process host stub for stub mode. The eval scripts only need session
 * bookkeeping plus the MoA experience/policy RPCs; persistence is not part of
 * the CI regression surface.
 */
export function createStubHost() {
  let seq = 0;
  const calls = [];
  const sessions = new Map();
  return {
    calls,
    sessions,
    async start() {},
    async stop() {},
    async call(method, params = {}) {
      calls.push({ method, params });
      switch (method) {
        case "session.create": {
          const session = {
            id: `stub-session-${++seq}`,
            title: params.title ?? "",
            mode: params.mode ?? "agent",
            projectPath: params.projectPath ?? null,
          };
          sessions.set(session.id, session);
          return { session };
        }
        case "tools.execute": {
          const args = params.args ?? {};
          const session = sessions.get(params.sessionId);
          const root = session?.projectPath;
          if (
            params.toolName === "Write" &&
            typeof args.path === "string" &&
            typeof args.content === "string" &&
            root
          ) {
            const base = resolve(root);
            const target = resolve(base, args.path);
            if (target !== base && !target.startsWith(base + sep)) {
              return {
                ok: false,
                isError: true,
                errorCode: "TOOL_FAILED",
                content: [{ type: "text", text: `path escapes workspace: ${args.path}` }],
                details: {},
              };
            }
            mkdirSync(dirname(target), { recursive: true });
            writeFileSync(target, args.content, "utf8");
            return { ok: true, content: [{ type: "text", text: `Wrote ${args.path}` }], details: {} };
          }
          return {
            ok: false,
            isError: true,
            errorCode: "TOOL_FAILED",
            content: [{ type: "text", text: `stub host does not execute ${String(params.toolName)}` }],
            details: {},
          };
        }
        case "session.beginTurn":
          return { turnId: `stub-turn-${++seq}` };
        case "session.delete":
          sessions.delete(params.sessionId);
          return {};
        case "project.instructions.resolve":
          return { entries: [] };
        case "moa_policy_get":
          return null;
        case "moa_experience_record":
          return { inserted: true };
        case "moa_experience_finalize":
          return { finalized: true };
        default:
          return {};
      }
    },
  };
}
