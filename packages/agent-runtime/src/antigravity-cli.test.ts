import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ANTIGRAVITY_CLI_API_STYLE, ANTIGRAVITY_CLI_VENDOR } from "@pi-desktop/shared";
import {
  completeWithAntigravityCli,
  delegateWithAntigravityCli,
  isAntigravityCliProvider,
  resolveAntigravityCliBinary,
} from "./antigravity-cli.js";
import { runCliDelegation } from "./cli-delegation.js";
import { callMoaReference } from "./consult-runtime.js";

let dir = "";
let fakeBinary = "";

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "pi-agy-test-"));
  fakeBinary = join(dir, "agy");
  // Mimics `agy --print ... --output-format json`: prints JSON whose response
  // echoes the received arguments so tests can assert the invocation.
  const descendantPidFile = join(dir, "descendant.pid");
  const escapedPidFile = join(dir, "escaped.pid");
  const escapedPipePidFile = join(dir, "escaped-pipe.pid");
  const leftoverPidFile = join(dir, "leftover.pid");
  const leftoverMarkerFile = join(dir, "leftover-late.txt");
  const successDetachedPidFile = join(dir, "success-detached.pid");
  const failLeftoverPidFile = join(dir, "fail-leftover.pid");
  const failLeftoverMarkerFile = join(dir, "fail-leftover-late.txt");
  const stubbornReadyFile = join(dir, "stubborn-term.ready");
  writeFileSync(
    fakeBinary,
    `#!${process.execPath}
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const argv = process.argv.slice(2);
if (argv.some((arg) => arg.includes("STUBBORN_TERM"))) {
  process.on("SIGTERM", () => {
    setTimeout(() => process.exit(0), 400);
  });
  writeFileSync(${JSON.stringify(stubbornReadyFile)}, "ready");
  setTimeout(() => {}, 60000);
} else if (argv.some((arg) => arg.includes("STUBBORN_DESCENDANT"))) {
  const child = spawn(
    process.execPath,
    ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
    { stdio: "ignore" },
  );
  writeFileSync(${JSON.stringify(descendantPidFile)}, String(child.pid));
  setTimeout(() => {}, 60000);
} else if (argv.some((arg) => arg.includes("ESCAPED_STDIO"))) {
  const child = spawn(
    process.execPath,
    ["-e", "setInterval(() => {}, 1000);"],
    { detached: true, stdio: ["ignore", 1, 2] },
  );
  child.unref();
  writeFileSync(${JSON.stringify(escapedPidFile)}, String(child.pid));
  setTimeout(() => {}, 60000);
} else if (argv.some((arg) => arg.includes("ESCAPED_PIPE"))) {
  const child = spawn(
    process.execPath,
    ["-e", "setInterval(() => {}, 1000);"],
    { detached: true, stdio: ["ignore", 1, 2] },
  );
  child.unref();
  writeFileSync(${JSON.stringify(escapedPipePidFile)}, String(child.pid));
  console.log(JSON.stringify({ status: "SUCCESS", response: "done" }));
  process.exit(0);
} else if (argv.some((arg) => arg.includes("SUCCESS_LEFTOVER"))) {
  const child = spawn(
    process.execPath,
    [
      "-e",
      "setTimeout(() => { require('node:fs').writeFileSync(" +
        JSON.stringify(${JSON.stringify(leftoverMarkerFile)}) +
        ", 'late'); }, 500);",
    ],
    { stdio: "ignore" },
  );
  writeFileSync(${JSON.stringify(leftoverPidFile)}, String(child.pid));
  console.log(JSON.stringify({ status: "SUCCESS", response: "done" }));
  process.exit(0);
} else if (argv.some((arg) => arg.includes("SUCCESS_DETACHED"))) {
  const child = spawn(
    process.execPath,
    ["-e", "setInterval(() => {}, 1000);"],
    { detached: true, stdio: "ignore" },
  );
  child.unref();
  writeFileSync(${JSON.stringify(successDetachedPidFile)}, String(child.pid));
  console.log(JSON.stringify({ status: "SUCCESS", response: "done" }));
  process.exit(0);
} else if (argv.some((arg) => arg.includes("FAIL_LEFTOVER"))) {
  const child = spawn(
    process.execPath,
    [
      "-e",
      "setTimeout(() => { require('node:fs').writeFileSync(" +
        JSON.stringify(${JSON.stringify(failLeftoverMarkerFile)}) +
        ", 'late'); }, 500);",
    ],
    { stdio: "ignore" },
  );
  writeFileSync(${JSON.stringify(failLeftoverPidFile)}, String(child.pid));
  process.exit(1);
} else if (argv.some((arg) => arg.includes("SLOW"))) {
  setTimeout(() => process.exit(0), 60000);
} else {
  const status = argv.includes("FAIL") ? "ERROR" : "SUCCESS";
  console.log(JSON.stringify({
    status,
    response: status === "SUCCESS" ? "PONG " + argv.join(" ") : "",
    error: status === "SUCCESS" ? undefined : "model conflict",
    usage: { input_tokens: 10, output_tokens: 5, thinking_tokens: 2, cache_read_tokens: 3, total_tokens: 20 },
  }));
}
`,
  );
  chmodSync(fakeBinary, 0o755);
});

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("completeWithAntigravityCli", () => {
  it("invokes the CLI with model/effort and sandbox settings, mapping usage", async () => {
    const result = await completeWithAntigravityCli({
      modelId: "claude-opus-5-5",
      cliBinaryPath: fakeBinary,
      systemPrompt: "system prompt",
      prompt: "user prompt",
      thinkingLevel: "high",
    });
    expect(result.text).toContain("--model claude-opus-5-5 --effort high");
    expect(result.text).toContain("--print");
    expect(result.text).toContain("--no-server");
    expect(result.text).toContain("system prompt");
    expect(result.text).toContain("--settings");
    expect(result.text).not.toContain("--dangerously-skip-permissions");
    expect(result.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      reasoningTokens: 2,
      cacheReadTokens: 3,
      totalTokens: 20,
    });
  });

  it("rejects with AbortError when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      completeWithAntigravityCli({
        modelId: "claude-opus-5-5",
        cliBinaryPath: fakeBinary,
        systemPrompt: "",
        prompt: "hi",
        thinkingLevel: "off",
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("throws when the CLI reports an error status", async () => {
    await expect(
      completeWithAntigravityCli({
        modelId: "claude-opus-5-5-high",
        cliBinaryPath: fakeBinary,
        systemPrompt: "",
        prompt: "FAIL",
        thinkingLevel: "high",
      }),
    ).rejects.toThrow("Antigravity CLI failed: model conflict");
  });

  it("detects the CLI provider by apiStyle or vendorKey", () => {
    expect(isAntigravityCliProvider({ apiStyle: ANTIGRAVITY_CLI_API_STYLE })).toBe(true);
    expect(isAntigravityCliProvider({ vendorKey: ANTIGRAVITY_CLI_VENDOR })).toBe(true);
    expect(isAntigravityCliProvider({ apiStyle: "anthropic_messages" })).toBe(false);
  });

  it("prefers an explicit binary path that exists", () => {
    expect(resolveAntigravityCliBinary(fakeBinary)).toBe(fakeBinary);
  });
});

describe("MoA reference call through the CLI provider", () => {
  it("uses the CLI transport instead of pi-ai when apiStyle is antigravity_cli", async () => {
    const outcome = await callMoaReference(
      {
        provider: {
          id: "antigravity-cli",
          name: "Antigravity CLI",
          vendorKey: ANTIGRAVITY_CLI_VENDOR,
          modelId: "gemini-4-neon",
          apiKey: "",
          authKind: "none",
          apiStyle: ANTIGRAVITY_CLI_API_STYLE,
          supportsReasoning: true,
          supportedThinkingLevels: ["off", "low", "medium", "high", "xhigh"],
          cliBinaryPath: fakeBinary,
        },
        thinkingLevel: "high",
      },
      { systemPrompt: "be brief", prompt: "say hi" },
      { limits: { transientMaxAttempts: 1 } },
    );
    expect(outcome.status).toBe("ok");
    expect(outcome.text).toContain("--model gemini-4-neon --effort high");
    expect(outcome.usage?.inputTokens).toBe(10);
  });
});

describe("Antigravity CLI delegation", () => {
  it("runs in the workspace with tools enabled (no deny-all settings) and returns output/usage", async () => {
    const result = await delegateWithAntigravityCli({
      task: "Fix the bug in app.ts",
      cwd: dir,
      modelId: "claude-opus-5-5",
      thinkingLevel: "low",
      binaryPath: fakeBinary,
    });
    expect(result.ok).toBe(true);
    expect(result.output).toContain("--print Fix the bug in app.ts");
    expect(result.output).toContain("--model claude-opus-5-5 --effort low");
    expect(result.output).toContain(`--add-dir ${dir}`);
    expect(result.output).toContain("--dangerously-skip-permissions");
    expect(result.output).not.toContain("--settings");
    expect(result.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      thinkingTokens: 2,
      cacheReadTokens: 3,
      totalTokens: 20,
    });
  });

  it("reports failure status as ok:false with the CLI error", async () => {
    const result = await delegateWithAntigravityCli({
      task: "FAIL",
      cwd: dir,
      binaryPath: fakeBinary,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toBe("model conflict");
  });

  it("rejects an unknown backend through the delegation registry", async () => {
    const result = await runCliDelegation({
      backendId: "nope" as never,
      task: "hi",
      cwd: dir,
      binaryPath: fakeBinary,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("unknown CLI backend");
  });

  it("kills the child on timeout and reports the timeout", async () => {
    const started = Date.now();
    const result = await delegateWithAntigravityCli({
      task: "SLOW",
      cwd: dir,
      binaryPath: fakeBinary,
      timeoutMs: 150,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("timed out");
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("kills the child when the abort signal fires mid-run", async () => {
    const controller = new AbortController();
    const pending = delegateWithAntigravityCli({
      task: "SLOW",
      cwd: dir,
      binaryPath: fakeBinary,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 100);
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.error).toContain("aborted");
  });

  it("waits for the child to close before reporting an aborted attempt", async () => {
    const readyFile = join(dir, "stubborn-term.ready");
    rmSync(readyFile, { force: true });
    const controller = new AbortController();
    const pending = delegateWithAntigravityCli({
      task: "STUBBORN_TERM",
      cwd: dir,
      binaryPath: fakeBinary,
      signal: controller.signal,
      timeoutMs: 5000,
    });
    for (let attempt = 0; attempt < 200 && !existsSync(readyFile); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(existsSync(readyFile)).toBe(true);
    const started = Date.now();
    controller.abort();
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.error).toContain("aborted");
    expect(Date.now() - started).toBeGreaterThanOrEqual(300);
  });

  it("kills descendants in the CLI process group on timeout", async () => {
    const pidFile = join(dir, "descendant.pid");
    rmSync(pidFile, { force: true });
    let descendantPid = 0;
    try {
      const result = await delegateWithAntigravityCli({
        task: "STUBBORN_DESCENDANT",
        cwd: dir,
        binaryPath: fakeBinary,
        timeoutMs: 400,
      });
      expect(result.ok).toBe(false);
      expect(result.error).toContain("timed out");
      descendantPid = Number(readFileSync(pidFile, "utf8"));
      expect(descendantPid).toBeGreaterThan(0);
      expect(() => process.kill(descendantPid, 0)).toThrow();
    } finally {
      if (descendantPid > 0) {
        try {
          process.kill(descendantPid, "SIGKILL");
        } catch {
          // already gone
        }
      }
    }
  });

  it("kills detached descendants on abort", async () => {
    const pidFile = join(dir, "escaped.pid");
    rmSync(pidFile, { force: true });
    const controller = new AbortController();
    let escapedPid = 0;
    try {
      const pending = delegateWithAntigravityCli({
        task: "ESCAPED_STDIO",
        cwd: dir,
        binaryPath: fakeBinary,
        signal: controller.signal,
        timeoutMs: 5000,
      });
      for (let attempt = 0; attempt < 300 && !existsSync(pidFile); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(existsSync(pidFile)).toBe(true);
      escapedPid = Number(readFileSync(pidFile, "utf8")) || 0;
      controller.abort();
      const result = await pending;
      expect(result.ok).toBe(false);
      expect(result.error).toContain("aborted");
      expect(escapedPid).toBeGreaterThan(0);
      expect(() => process.kill(escapedPid, 0)).toThrow();
    } finally {
      if (escapedPid === 0) {
        try {
          escapedPid = Number(readFileSync(pidFile, "utf8")) || 0;
        } catch {
          // no child was started
        }
      }
      if (escapedPid > 0) {
        try {
          process.kill(escapedPid, "SIGKILL");
        } catch {
          // already gone
        }
      }
    }
  });

  it("settles a successful exit whose stdio is held by a detached descendant", async () => {
    const pidFile = join(dir, "escaped-pipe.pid");
    rmSync(pidFile, { force: true });
    let escapedPid = 0;
    try {
      const started = Date.now();
      const result = await delegateWithAntigravityCli({
        task: "ESCAPED_PIPE",
        cwd: dir,
        binaryPath: fakeBinary,
        timeoutMs: 5000,
      });
      const elapsed = Date.now() - started;
      escapedPid = Number(readFileSync(pidFile, "utf8")) || 0;
      expect(result.ok).toBe(true);
      expect(elapsed).toBeLessThan(3000);
      expect(escapedPid).toBeGreaterThan(0);
      expect(() => process.kill(escapedPid, 0)).toThrow();
    } finally {
      if (escapedPid === 0) {
        try {
          escapedPid = Number(readFileSync(pidFile, "utf8")) || 0;
        } catch {
          // no child was started
        }
      }
      if (escapedPid > 0) {
        try {
          process.kill(escapedPid, "SIGKILL");
        } catch {
          // already gone
        }
      }
    }
  });

  it("kills detached descendants left behind by a successful CLI exit", async () => {
    const pidFile = join(dir, "success-detached.pid");
    rmSync(pidFile, { force: true });
    let detachedPid = 0;
    try {
      const started = Date.now();
      const result = await delegateWithAntigravityCli({
        task: "SUCCESS_DETACHED",
        cwd: dir,
        binaryPath: fakeBinary,
        timeoutMs: 5000,
      });
      detachedPid = Number(readFileSync(pidFile, "utf8")) || 0;
      expect(result.ok).toBe(true);
      expect(Date.now() - started).toBeLessThan(3000);
      expect(detachedPid).toBeGreaterThan(0);
      expect(() => process.kill(detachedPid, 0)).toThrow();
    } finally {
      if (detachedPid > 0) {
        try {
          process.kill(detachedPid, "SIGKILL");
        } catch {
          // already gone
        }
      }
    }
  });

  it("cleans up leftover processes before reporting a nonzero exit", async () => {
    const pidFile = join(dir, "fail-leftover.pid");
    const markerFile = join(dir, "fail-leftover-late.txt");
    rmSync(pidFile, { force: true });
    rmSync(markerFile, { force: true });
    let leftoverPid = 0;
    try {
      const result = await delegateWithAntigravityCli({
        task: "FAIL_LEFTOVER",
        cwd: dir,
        binaryPath: fakeBinary,
        timeoutMs: 5000,
      });
      expect(result.ok).toBe(false);
      expect(result.error).toContain("exited with code 1");
      leftoverPid = Number(readFileSync(pidFile, "utf8")) || 0;
      expect(leftoverPid).toBeGreaterThan(0);
      await new Promise((resolve) => setTimeout(resolve, 700));
      expect(existsSync(markerFile)).toBe(false);
      expect(() => process.kill(leftoverPid, 0)).toThrow();
    } finally {
      if (leftoverPid > 0) {
        try {
          process.kill(leftoverPid, "SIGKILL");
        } catch {
          // already gone
        }
      }
    }
  });

  it("cleans leftover same-group processes before reporting success", async () => {
    const pidFile = join(dir, "leftover.pid");
    const markerFile = join(dir, "leftover-late.txt");
    rmSync(pidFile, { force: true });
    rmSync(markerFile, { force: true });
    let leftoverPid = 0;
    try {
      const result = await delegateWithAntigravityCli({
        task: "SUCCESS_LEFTOVER",
        cwd: dir,
        binaryPath: fakeBinary,
        timeoutMs: 5000,
      });
      expect(result.ok).toBe(true);
      leftoverPid = Number(readFileSync(pidFile, "utf8")) || 0;
      expect(leftoverPid).toBeGreaterThan(0);
      await new Promise((resolve) => setTimeout(resolve, 700));
      expect(existsSync(markerFile)).toBe(false);
      expect(() => process.kill(leftoverPid, 0)).toThrow();
    } finally {
      if (leftoverPid > 0) {
        try {
          process.kill(leftoverPid, "SIGKILL");
        } catch {
          // already gone
        }
      }
    }
  });

  it("dispatches the registered Antigravity adapter", async () => {
    const result = await runCliDelegation({
      backendId: "antigravity-cli",
      task: "Reply PONG",
      cwd: dir,
      binaryPath: fakeBinary,
    });
    expect(result.ok).toBe(true);
    expect(result.output).toContain("--print Reply PONG");
  });
});

describe("Antigravity CLI subagent restriction mapping", () => {
  const readOnlyTools = ["Read", "Glob", "Grep"];

  it("denies write, shell and privileged CLI tools for a read-only tool set", async () => {
    const { antigravityCliSubagentDenyRules } = await import("./antigravity-cli.js");
    const deny = antigravityCliSubagentDenyRules({
      toolNames: readOnlyTools,
      permission: "inherit",
      sessionPermission: "auto",
    });
    expect(deny).not.toContain("read_file(*)");
    expect(deny).toEqual(
      expect.arrayContaining(["write_file(*)", "command(*)", "mcp(*)", "read_url(*)", "execute_url(*)", "download_url(*)"]),
    );
  });

  it("allows resolved tools while still denying unmapped privileged tools", async () => {
    const { antigravityCliSubagentDenyRules } = await import("./antigravity-cli.js");
    const deny = antigravityCliSubagentDenyRules({
      toolNames: ["Read", "Bash", "Edit", "BrowserPreview"],
      permission: "auto",
    });
    expect(deny).not.toContain("read_file(*)");
    expect(deny).not.toContain("command(*)");
    expect(deny).not.toContain("write_file(*)");
    expect(deny).toEqual(expect.arrayContaining(["mcp(*)", "read_url(*)"]));
  });

  it("uses the session permission when the definition inherits it", async () => {
    const { antigravityCliSubagentDenyRules } = await import("./antigravity-cli.js");
    const allTools = ["Read", "Glob", "Grep", "Bash", "Edit", "Write"];
    const inheritedAsk = antigravityCliSubagentDenyRules({
      toolNames: allTools,
      permission: "inherit",
      sessionPermission: "ask",
    });
    expect(inheritedAsk).toEqual(expect.arrayContaining(["write_file(*)", "command(*)"]));
    expect(inheritedAsk).not.toContain("read_file(*)");
    const unknownMode = antigravityCliSubagentDenyRules({ toolNames: allTools, permission: "inherit" });
    expect(unknownMode).toEqual(expect.arrayContaining(["write_file(*)", "command(*)"]));
    const inheritedAuto = antigravityCliSubagentDenyRules({
      toolNames: allTools,
      permission: "inherit",
      sessionPermission: "auto",
    });
    expect(inheritedAuto).not.toContain("write_file(*)");
    expect(inheritedAuto).not.toContain("command(*)");
  });

  it("maps permission ask and accept-edits to denies the non-interactive CLI can honor", async () => {
    const { antigravityCliSubagentDenyRules } = await import("./antigravity-cli.js");
    const allTools = ["Read", "Glob", "Grep", "Bash", "Edit", "Write"];
    const ask = antigravityCliSubagentDenyRules({ toolNames: allTools, permission: "ask" });
    expect(ask).toEqual(expect.arrayContaining(["write_file(*)", "command(*)"]));
    expect(ask).not.toContain("read_file(*)");
    const acceptEdits = antigravityCliSubagentDenyRules({ toolNames: allTools, permission: "accept-edits" });
    expect(acceptEdits).not.toContain("write_file(*)");
    expect(acceptEdits).toContain("command(*)");
  });

  it("passes deny rules through --settings while keeping skip-permissions", async () => {
    const { antigravityCliSubagentDenyRules } = await import("./antigravity-cli.js");
    const result = await delegateWithAntigravityCli({
      task: "Review the diff",
      cwd: dir,
      binaryPath: fakeBinary,
      denyPermissions: antigravityCliSubagentDenyRules({
        toolNames: readOnlyTools,
        permission: "inherit",
        sessionPermission: "auto",
      }),
    });
    expect(result.ok).toBe(true);
    expect(result.output).toContain("--dangerously-skip-permissions");
    expect(result.output).toContain("--settings");
    expect(result.output).toContain('"deny":["write_file(*)","command(*)"');
    expect(result.output).not.toContain("read_file(*)");
  });
});
