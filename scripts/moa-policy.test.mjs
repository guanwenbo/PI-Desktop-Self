import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_MOA_POLICY_CONTENT,
  DEFAULT_POLICY_KEY,
  MAX_POLICY_CONTENT_BYTES,
  MAX_TRAJECTORY_BYTES,
  buildPolicyEdit,
  runMoaPolicy,
  sanitizeTrajectory,
} from "./moa-policy.mjs";

function rpcError(message, fields) {
  return Object.assign(new Error(message), fields);
}

function makeDeps({ rpc, trajectories = [], files = {} } = {}) {
  const out = [];
  const err = [];
  const calls = [];
  return {
    calls,
    stdout: () => out.join("\n"),
    stderr: () => err.join("\n"),
    deps: {
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
      readTrajectories: async () => trajectories,
      readFile: async (path) => files[path] ?? "",
      rpc: async (method, params) => {
        calls.push({ method, params });
        if (!rpc) throw new Error(`unexpected RPC ${method}`);
        return rpc(method, params);
      },
    },
  };
}

test("sanitizeTrajectory removes thinking, identity, paths, and emails", () => {
  const raw = [
    "<think>private chain of thought</think>",
    "<thinking>more hidden ideas</thinking>",
    "Contact alice@example.com about /Users/alice/project/secret.ts",
    "Windows path C:\\Users\\alice\\AppData\\token.txt and /home/bob/.ssh/id_rsa",
    "also ~/notes/private.txt and C:\\Users\\bob\\x.txt",
    '{"sessionId":"s-abc-123","userId":"user-42","thinking":"hidden reasoning","reasoning_content":"more hidden thought","email":"bob@example.com","outcome":"failure"}',
    "Authorization: Bearer sk-secret-token-abcdefghijklmnopqrstuvwxyz",
  ].join("\n");
  const { text, truncated } = sanitizeTrajectory(raw);
  assert.equal(truncated, false);
  assert.doesNotMatch(text, /private chain of thought/);
  assert.doesNotMatch(text, /more hidden ideas/);
  assert.doesNotMatch(text, /hidden reasoning/);
  assert.doesNotMatch(text, /more hidden thought/);
  assert.doesNotMatch(text, /alice@example\.com/);
  assert.doesNotMatch(text, /bob@example\.com/);
  assert.doesNotMatch(text, /\/Users\/alice/);
  assert.doesNotMatch(text, /\/home\/bob/);
  assert.doesNotMatch(text, /AppData/);
  assert.doesNotMatch(text, /s-abc-123/);
  assert.doesNotMatch(text, /user-42/);
  assert.doesNotMatch(text, /secret-token/);
  assert.match(text, /"sessionId":"<redacted>"/);
  assert.match(text, /<email>/);
  assert.match(text, /<path>/);
  assert.match(text, /"outcome":"failure"/);
});

test("sanitizeTrajectory bounds each trajectory to 256 KiB without splitting code points", () => {
  const big = "😀".repeat(MAX_TRAJECTORY_BYTES);
  const { text, truncated } = sanitizeTrajectory(big);
  assert.equal(truncated, true);
  assert.ok(Buffer.byteLength(text, "utf8") <= MAX_TRAJECTORY_BYTES);
  assert.doesNotMatch(text, /\uFFFD/);
  const small = sanitizeTrajectory("short trajectory");
  assert.equal(small.truncated, false);
  assert.equal(small.text, "short trajectory");
});

test("optimize --dry-run makes no RPC calls and emits a PolicyEdit", async () => {
  const harness = makeDeps({
    trajectories: [
      {
        name: "traj-1.jsonl",
        content:
          '{"outcome":"failure","timingClass":"missed","adopted":0,"note":"mail alice@example.com at /Users/alice/app.ts"}',
      },
    ],
  });
  const code = await runMoaPolicy(["optimize", "--trajectories", "fixtures", "--dry-run"], harness.deps);
  assert.equal(code, 0);
  assert.equal(harness.calls.length, 0);
  const output = JSON.parse(harness.stdout());
  assert.equal(output.dryRun, true);
  assert.equal(output.command, "optimize");
  assert.equal(output.edit.policyKey, DEFAULT_POLICY_KEY);
  assert.match(output.edit.contentHash, /^[0-9a-f]{64}$/);
  assert.match(output.edit.content, /## Learned guidance/);
  assert.match(output.edit.content, /## Trigger criteria/);
  assert.match(output.edit.content, /missed opportunities/);
  assert.equal(output.edit.stats.trajectories, 1);
  assert.equal(output.edit.stats.signals.failure, 1);
  assert.equal(output.edit.stats.signals.missed, 1);
  assert.equal(output.edit.baseRevision, null);
  assert.equal(output.wouldPublish.method, "moa_policy_publish");
  assert.equal(output.wouldPublish.params.source, "optimizer");
  assert.doesNotMatch(harness.stdout(), /alice@example\.com/);
  assert.doesNotMatch(harness.stdout(), /\/Users\/alice/);
});

test("optimize publishes through host-core RPC with the active revision", async () => {
  const base = `${DEFAULT_MOA_POLICY_CONTENT}\n## Learned guidance\n\n- stale line\n`;
  const harness = makeDeps({
    trajectories: [{ name: "t1", content: '{"outcome":"success","adopted":1}' }],
    rpc: async (method, params) => {
      if (method === "moa_policy_get") {
        return { revision: 3, contentHash: "abc", content: base, publishedAt: 1 };
      }
      if (method === "moa_policy_publish") {
        return { revision: 4, contentHash: "def", status: "active" };
      }
      throw new Error(`unexpected ${method}`);
    },
  });
  const code = await runMoaPolicy(["optimize", "--trajectories", "fixtures"], harness.deps);
  assert.equal(code, 0);
  assert.deepEqual(
    harness.calls.map((call) => call.method),
    ["moa_policy_get", "moa_policy_publish"],
  );
  const publish = harness.calls[1].params;
  assert.equal(publish.policyKey, DEFAULT_POLICY_KEY);
  assert.equal(publish.expectedRevision, 3);
  assert.equal(publish.source, "optimizer");
  assert.doesNotMatch(publish.content, /stale line/);
  assert.match(publish.content, /## Learned guidance/);
  const output = JSON.parse(harness.stdout());
  assert.equal(output.published.revision, 4);
  assert.equal(output.edit.baseRevision, 3);
});

test("optimize publishes expectedRevision 0 when no active policy exists", async () => {
  const harness = makeDeps({
    trajectories: [{ name: "t1", content: "plain trajectory" }],
    rpc: async (method, params) => {
      if (method === "moa_policy_get") throw rpcError("no active policy revision", { errorCode: "NOT_FOUND" });
      if (method === "moa_policy_publish") {
        assert.equal(params.expectedRevision, 0);
        assert.equal(params.policyKey, DEFAULT_POLICY_KEY);
        return { revision: 1, contentHash: "h", status: "active" };
      }
      throw new Error(`unexpected ${method}`);
    },
  });
  const code = await runMoaPolicy(["optimize", "--trajectories", "fixtures", "--budget", "5"], harness.deps);
  assert.equal(code, 0);
  assert.equal(harness.calls.length, 2);
  const output = JSON.parse(harness.stdout());
  assert.equal(output.edit.stats.budget, 5);
  assert.equal(output.edit.baseRevision, 0);
});

test("buildPolicyEdit is deterministic and replaces stale learned guidance", () => {
  const trajectories = [
    { name: "a", content: '{"outcome":"failure","timingClass":"too_late"}' },
    { name: "b", content: '{"outcome":"success","adopted":1}' },
  ];
  const first = buildPolicyEdit({ policyKey: "k", baseRevision: 1, baseContent: DEFAULT_MOA_POLICY_CONTENT, trajectories });
  const repeat = buildPolicyEdit({ policyKey: "k", baseRevision: 1, baseContent: DEFAULT_MOA_POLICY_CONTENT, trajectories });
  assert.deepEqual(first, repeat);
  const second = buildPolicyEdit({ policyKey: "k", baseRevision: 2, baseContent: first.content, trajectories });
  assert.equal(second.content, first.content);
  assert.ok(Buffer.byteLength(first.content, "utf8") <= MAX_POLICY_CONTENT_BYTES);
  assert.match(first.content, /too-late consultations/);
});

test("publish --dry-run makes no RPC calls", async () => {
  const harness = makeDeps({ files: { "policy.md": "## Trigger criteria\n\nbody\n" } });
  const code = await runMoaPolicy(
    ["publish", "--file", "policy.md", "--revision", "2", "--source", "optimizer", "--dry-run"],
    harness.deps,
  );
  assert.equal(code, 0);
  assert.equal(harness.calls.length, 0);
  const output = JSON.parse(harness.stdout());
  assert.equal(output.dryRun, true);
  assert.equal(output.wouldCall.method, "moa_policy_publish");
  assert.equal(output.wouldCall.params.policyKey, DEFAULT_POLICY_KEY);
  assert.equal(output.wouldCall.params.expectedRevision, 2);
  assert.equal(output.wouldCall.params.source, "optimizer");
  assert.match(output.wouldCall.params.contentHash, /^[0-9a-f]{64}$/);
});

test("publish resolves expectedRevision via moa_policy_get then calls moa_policy_publish", async () => {
  const harness = makeDeps({
    rpc: async (method, params) => {
      if (method === "moa_policy_get") return { revision: 7, content: "old", contentHash: "x", publishedAt: 1 };
      if (method === "moa_policy_publish") {
        assert.equal(params.expectedRevision, 7);
        assert.equal(params.content, "new policy body");
        assert.equal(params.source, "manual");
        return { revision: 8, contentHash: "y", status: "active" };
      }
      throw new Error(`unexpected ${method}`);
    },
  });
  const code = await runMoaPolicy(
    ["publish", "--policy-key", "custom-key", "--content", "new policy body"],
    harness.deps,
  );
  assert.equal(code, 0);
  assert.deepEqual(harness.calls.map((c) => c.method), ["moa_policy_get", "moa_policy_publish"]);
  assert.equal(harness.calls[0].params.policyKey, "custom-key");
  const output = JSON.parse(harness.stdout());
  assert.equal(output.result.revision, 8);
});

test("publish with --source import_approved calls moa_policy_import_approved with approvedBy", async () => {
  const harness = makeDeps({
    rpc: async (method, params) => {
      assert.equal(method, "moa_policy_import_approved");
      assert.equal(params.approvedBy, "admin-1");
      assert.equal(params.expectedRevision, 4);
      return { revision: 5, contentHash: "z", status: "active" };
    },
  });
  const code = await runMoaPolicy(
    ["publish", "--content", "approved body", "--revision", "4", "--source", "import_approved", "--approved-by", "admin-1"],
    harness.deps,
  );
  assert.equal(code, 0);
  assert.equal(harness.calls.length, 1);
});

test("rollback calls moa_policy_rollback and dry-run sends nothing", async () => {
  const dry = makeDeps();
  const dryCode = await runMoaPolicy(["rollback", "--revision", "1", "--dry-run"], dry.deps);
  assert.equal(dryCode, 0);
  assert.equal(dry.calls.length, 0);
  const dryOutput = JSON.parse(dry.stdout());
  assert.equal(dryOutput.wouldCall.method, "moa_policy_rollback");
  assert.equal(dryOutput.wouldCall.params.targetRevision, 1);

  const live = makeDeps({
    rpc: async (method, params) => {
      assert.equal(method, "moa_policy_rollback");
      assert.deepEqual(params, { policyKey: DEFAULT_POLICY_KEY, targetRevision: 1 });
      return { revision: 1, contentHash: "h1", status: "active" };
    },
  });
  const code = await runMoaPolicy(["rollback", "--revision", "1"], live.deps);
  assert.equal(code, 0);
  assert.equal(live.calls.length, 1);
  assert.equal(JSON.parse(live.stdout()).result.revision, 1);
});

test("rollback surfaces HASH_MISMATCH and ALREADY_ACTIVE with exit code 1", async () => {
  const hashMismatch = makeDeps({
    rpc: async () => {
      throw rpcError("policy content hash mismatch", { errorCode: "HASH_MISMATCH" });
    },
  });
  assert.equal(await runMoaPolicy(["rollback", "--revision", "1"], hashMismatch.deps), 1);
  assert.match(hashMismatch.stderr(), /HASH_MISMATCH/);

  const alreadyActive = makeDeps({
    rpc: async () => {
      throw rpcError("target revision is already active", { rpc: { data: { errorCode: "ALREADY_ACTIVE" } } });
    },
  });
  assert.equal(await runMoaPolicy(["rollback", "--revision", "1"], alreadyActive.deps), 1);
  assert.match(alreadyActive.stderr(), /ALREADY_ACTIVE/);
});

test("publish surfaces REVISION_CONFLICT with exit code 1", async () => {
  const harness = makeDeps({
    rpc: async () => {
      throw rpcError("revision conflict: expected 1, active is 2", { code: "REVISION_CONFLICT" });
    },
  });
  const code = await runMoaPolicy(["publish", "--content", "body", "--revision", "1"], harness.deps);
  assert.equal(code, 1);
  assert.match(harness.stderr(), /REVISION_CONFLICT/);
});

// Host RPC wire errors carry a numeric JSON-RPC `code` alongside the stable
// string code in `errorCode` / `data.errorCode` (CR1-08).
function hostRpcError(message, code, errorCodeValue) {
  return Object.assign(new Error(message), {
    code,
    errorCode: errorCodeValue,
    rpc: { code, message, data: { errorCode: errorCodeValue } },
  });
}

test("optimize treats a numeric host NOT_FOUND (code 1007) as a fresh install and publishes revision 1", async () => {
  const harness = makeDeps({
    trajectories: [{ name: "t1", content: "plain trajectory" }],
    rpc: async (method, params) => {
      if (method === "moa_policy_get") {
        throw hostRpcError("moa_policy_get: no active policy revision", 1007, "NOT_FOUND");
      }
      if (method === "moa_policy_publish") {
        assert.equal(params.expectedRevision, 0);
        return { revision: 1, contentHash: "h", status: "active" };
      }
      throw new Error(`unexpected ${method}`);
    },
  });
  const code = await runMoaPolicy(["optimize", "--trajectories", "fixtures"], harness.deps);
  assert.equal(code, 0);
  assert.equal(harness.calls.length, 2);
  const output = JSON.parse(harness.stdout());
  assert.equal(output.edit.baseRevision, 0);
  assert.equal(output.published.revision, 1);
});

test("publish resolves expectedRevision 0 when moa_policy_get fails with a numeric host NOT_FOUND", async () => {
  const harness = makeDeps({
    rpc: async (method, params) => {
      if (method === "moa_policy_get") {
        throw hostRpcError("moa_policy_get: no active policy revision", 1007, "NOT_FOUND");
      }
      if (method === "moa_policy_publish") {
        assert.equal(params.expectedRevision, 0);
        return { revision: 1, contentHash: "h", status: "active" };
      }
      throw new Error(`unexpected ${method}`);
    },
  });
  const code = await runMoaPolicy(["publish", "--content", "first policy"], harness.deps);
  assert.equal(code, 0);
  assert.deepEqual(harness.calls.map((call) => call.method), ["moa_policy_get", "moa_policy_publish"]);
});

test("a numeric host error that is not NOT_FOUND still fails the command and reports its string code", async () => {
  const harness = makeDeps({
    trajectories: [{ name: "t1", content: "plain trajectory" }],
    rpc: async () => {
      throw hostRpcError("moa_policy_get: database failure", 1000, "DB_ERROR");
    },
  });
  const code = await runMoaPolicy(["optimize", "--trajectories", "fixtures"], harness.deps);
  assert.equal(code, 1);
  assert.match(harness.stderr(), /DB_ERROR/);
  assert.doesNotMatch(harness.stderr(), /^moa-policy: 1000:/);
});

test("argument validation fails with exit code 1 and does not call RPC", async () => {
  const missingTrajectories = makeDeps();
  assert.equal(await runMoaPolicy(["optimize", "--dry-run"], missingTrajectories.deps), 1);
  assert.equal(missingTrajectories.calls.length, 0);

  const missingContent = makeDeps();
  assert.equal(await runMoaPolicy(["publish"], missingContent.deps), 1);
  assert.equal(missingContent.calls.length, 0);

  const missingRevision = makeDeps();
  assert.equal(await runMoaPolicy(["rollback", "--dry-run"], missingRevision.deps), 1);
  assert.equal(missingRevision.calls.length, 0);

  const emptyTrajectories = makeDeps({ trajectories: [{ name: "empty", content: "   \n" }] });
  assert.equal(
    await runMoaPolicy(["optimize", "--trajectories", "fixtures", "--dry-run"], emptyTrajectories.deps),
    1,
  );
  assert.match(emptyTrajectories.stderr(), /no usable trajectories/);
});

test("built-in policy mirror keeps the anti-consensus sentence in both copies", async () => {
  const { readFileSync } = await import("node:fs");
  const sentence =
    "Agreement across candidates is supporting signal, not independent proof; disagreement is a reason to inspect the evidence, not to vote.";
  assert.ok(DEFAULT_MOA_POLICY_CONTENT.includes(sentence));
  const source = readFileSync(
    new URL("../packages/agent-runtime/src/moa/policy.ts", import.meta.url),
    "utf8",
  );
  assert.ok(source.includes(sentence), "policy.ts and scripts/moa-policy.mjs drifted apart");
});
