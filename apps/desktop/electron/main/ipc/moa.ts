/**
 * MoA IPC channels (REQ-20261217-pi-moa-mode, design 6.1 / 6.3 / T-22).
 *
 * Main is a thin forwarder: it checks argument shapes, forwards to the
 * host-core RPC, and maps transport failures to a structured MoA error. No
 * business rules, no SQLite access, and no credentials pass through here.
 */
import {
  IPC,
  MOA_ERROR_CODES,
  MOA_POLICY_SOURCES,
  type MoaPolicySource,
} from "@pi-desktop/shared";
import type { HostProcess } from "../host-process";
import type { IpcRegistrar } from "./types";

export type MoaIpcDependencies = {
  registrar: IpcRegistrar;
  getHost: () => HostProcess | null;
};

type JsonObject = Record<string, unknown>;

type StructuredError = Error & { errorCode: string; data?: JsonObject };

const PRESERVED_CODES = new Set<string>(MOA_ERROR_CODES);

function isPlainObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function moaFailure(code: string, message: string, data?: JsonObject): StructuredError {
  return Object.assign(new Error(message), {
    errorCode: code,
    data: { errorCode: code, ...(data ?? {}) },
  });
}

function validationFailed(message: string): StructuredError {
  return moaFailure("VALIDATION_FAILED", message);
}

function isNonNegativeRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function errorCodeOf(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const raw = error as { errorCode?: unknown; data?: unknown };
  if (typeof raw.errorCode === "string") return raw.errorCode;
  if (isPlainObject(raw.data) && typeof raw.data.errorCode === "string") {
    return raw.data.errorCode;
  }
  return undefined;
}

/**
 * Preserve host-core's structured MoA error (code + `data`, so
 * `PARTIAL_FAILURE` still carries the applied session override). Anything
 * without a known MoA code becomes `MOA_RPC_FAILED`.
 */
function forwardError(error: unknown): StructuredError {
  const raw = (error && typeof error === "object" ? error : {}) as {
    message?: unknown;
    data?: unknown;
  };
  const data = isPlainObject(raw.data) ? raw.data : undefined;
  const code = errorCodeOf(error);
  const message =
    typeof raw.message === "string" && raw.message ? raw.message : "MoA RPC failed";
  if (code && PRESERVED_CODES.has(code)) {
    return Object.assign(new Error(message), {
      errorCode: code,
      data: { ...(data ?? {}), errorCode: code },
    });
  }
  return moaFailure("MOA_RPC_FAILED", message, code ? { cause: code } : undefined);
}

function experienceQueryArg(value: unknown): JsonObject {
  if (value === undefined || value === null) return {};
  if (!isPlainObject(value)) throw validationFailed("query must be an object");
  const query: JsonObject = {};
  if (value.since !== undefined) {
    if (typeof value.since !== "number" || !Number.isFinite(value.since)) {
      throw validationFailed("since must be a finite number");
    }
    query.since = value.since;
  }
  if (value.until !== undefined) {
    if (typeof value.until !== "number" || !Number.isFinite(value.until)) {
      throw validationFailed("until must be a finite number");
    }
    query.until = value.until;
  }
  if (value.sessionId !== undefined) {
    if (typeof value.sessionId !== "string") {
      throw validationFailed("sessionId must be a string");
    }
    query.sessionId = value.sessionId;
  }
  return query;
}

function experienceListQueryArg(value: unknown): JsonObject {
  if (value === undefined || value === null) return {};
  if (!isPlainObject(value)) throw validationFailed("query must be an object");
  const query: JsonObject = {};
  if (value.limit !== undefined) {
    if (
      typeof value.limit !== "number" ||
      !Number.isSafeInteger(value.limit) ||
      value.limit < 1 ||
      value.limit > 200
    ) {
      throw validationFailed("limit must be an integer between 1 and 200");
    }
    query.limit = value.limit;
  }
  if (value.cursor !== undefined) {
    if (typeof value.cursor !== "string") throw validationFailed("cursor must be a string");
    query.cursor = value.cursor;
  }
  if (value.sessionId !== undefined) {
    if (typeof value.sessionId !== "string") {
      throw validationFailed("sessionId must be a string");
    }
    query.sessionId = value.sessionId;
  }
  return query;
}

function policyPublishArg(value: unknown): JsonObject {
  if (!isPlainObject(value)) throw validationFailed("policy publish input must be an object");
  const { policyKey, content, expectedRevision, source } = value;
  if (!isNonEmptyString(policyKey)) throw validationFailed("policyKey is required");
  if (typeof content !== "string") throw validationFailed("content must be a string");
  if (!isNonNegativeRevision(expectedRevision)) {
    throw validationFailed("expectedRevision must be an integer >= 0");
  }
  if (
    typeof source !== "string" ||
    !(MOA_POLICY_SOURCES as readonly string[]).includes(source)
  ) {
    throw validationFailed(`source must be one of: ${MOA_POLICY_SOURCES.join(", ")}`);
  }
  return { policyKey, content, expectedRevision, source: source as MoaPolicySource };
}

function policyRollbackArg(value: unknown): JsonObject {
  if (!isPlainObject(value)) throw validationFailed("policy rollback input must be an object");
  const { policyKey, targetRevision } = value;
  if (!isNonEmptyString(policyKey)) throw validationFailed("policyKey is required");
  if (!isNonNegativeRevision(targetRevision)) {
    throw validationFailed("targetRevision must be an integer >= 0");
  }
  return { policyKey, targetRevision };
}

export function registerMoaIpc({ registrar, getHost }: MoaIpcDependencies): void {
  const callHost = async <T>(method: string, params?: unknown): Promise<T> => {
    const host = getHost();
    if (!host) throw moaFailure("MOA_RPC_FAILED", "host unavailable");
    return params === undefined ? host.call<T>(method) : host.call<T>(method, params);
  };

  const forward = async <T>(method: string, params?: unknown): Promise<T> => {
    try {
      return await callHost<T>(method, params);
    } catch (error) {
      throw forwardError(error);
    }
  };

  registrar.handle(IPC.invoke.moaConfigGet, async () => {
    // Contract (design 6.3): a config read reports `MOA_RPC_FAILED` when the
    // host cannot answer; the underlying code stays in `details.cause`.
    try {
      return await callHost("moa_config_get");
    } catch (error) {
      const message =
        error instanceof Error && error.message ? error.message : "MoA RPC failed";
      const cause = errorCodeOf(error);
      throw moaFailure("MOA_RPC_FAILED", message, cause ? { cause } : undefined);
    }
  });

  registrar.handle(IPC.invoke.moaConfigUpdate, async (config: unknown, revision: unknown) => {
    if (!isPlainObject(config)) throw validationFailed("config must be an object");
    if (!isNonNegativeRevision(revision)) {
      throw validationFailed("revision must be an integer >= 0");
    }
    return forward("moa_config_update", { config, expectedRevision: revision });
  });

  registrar.handle(IPC.invoke.moaExperienceSummary, async (query: unknown) =>
    forward("moa_experience_summary", experienceQueryArg(query)),
  );

  registrar.handle(IPC.invoke.moaExperienceList, async (query: unknown) =>
    forward("moa_experience_list", experienceListQueryArg(query)),
  );

  registrar.handle(IPC.invoke.moaPolicyGet, async (policyKey: unknown) => {
    if (!isNonEmptyString(policyKey)) throw validationFailed("policyKey is required");
    return forward("moa_policy_get", { policyKey });
  });

  registrar.handle(IPC.invoke.moaPolicyPublish, async (input: unknown) =>
    forward("moa_policy_publish", policyPublishArg(input)),
  );

  registrar.handle(IPC.invoke.moaPolicyRollback, async (input: unknown) =>
    forward("moa_policy_rollback", policyRollbackArg(input)),
  );

  registrar.handle(
    IPC.invoke.sessionSetMoaGroup,
    async (sessionId: unknown, groupId: unknown, setAsGlobalDefault: unknown) => {
      if (!isNonEmptyString(sessionId)) throw validationFailed("sessionId is required");
      if (groupId !== null && groupId !== undefined && typeof groupId !== "string") {
        throw validationFailed("groupId must be a string or null");
      }
      if (setAsGlobalDefault !== undefined && typeof setAsGlobalDefault !== "boolean") {
        throw validationFailed("setAsGlobalDefault must be a boolean");
      }
      return forward("session.setMoaGroup", {
        sessionId,
        groupId: typeof groupId === "string" ? groupId : null,
        setAsGlobalDefault: setAsGlobalDefault === true,
      });
    },
  );
}
