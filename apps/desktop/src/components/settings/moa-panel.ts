/**
 * Pure MoA insights panel logic for the settings page
 * (REQ-20261217-pi-moa-mode, design 6.1 / 6.3, T-25).
 *
 * Loads the experience aggregate and the active consultation policy through the
 * typed MoA API, rolls the policy back to the previous active revision, and
 * maps structured failures to their `moa.errors.*` / `moa.panel.*` i18n keys.
 * Everything with runtime effects (fetch on mount, confirm dialog, toasts)
 * stays in `MoaPanel.tsx`.
 */
import type {
  MoaExperienceQuery,
  MoaExperienceSummary,
  MoaPolicyRevisionResult,
  MoaPolicyRollbackInput,
  MoaPolicySnapshot,
} from "@pi-desktop/shared";

/** Logical key of the consultation policy (design 6.4 `moa.policy.policyKey`). */
export const MOA_PANEL_POLICY_KEY = "consult-reference-models";

export type MoaPanelClient = {
  experienceSummary: (query?: MoaExperienceQuery) => Promise<MoaExperienceSummary>;
  policyGet: (policyKey: string) => Promise<MoaPolicySnapshot>;
  policyRollback: (input: MoaPolicyRollbackInput) => Promise<MoaPolicyRevisionResult>;
};

type CodedError = { code?: unknown; errorCode?: unknown; data?: unknown };

function errorCodeOf(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const raw = error as CodedError;
  if (typeof raw.code === "string") return raw.code;
  if (typeof raw.errorCode === "string") return raw.errorCode;
  if (raw.data && typeof raw.data === "object") {
    const nested = (raw.data as { errorCode?: unknown }).errorCode;
    if (typeof nested === "string") return nested;
  }
  return undefined;
}

const KNOWN_ERROR_CODES = new Set([
  "VALIDATION_FAILED",
  "CONFLICT",
  "PARTIAL_FAILURE",
  "PERSIST_FAILED",
  "DB_ERROR",
  "MOA_RPC_FAILED",
  "SESSION_NOT_FOUND",
  "GROUP_NOT_FOUND",
  "GROUP_DISABLED",
  "NOT_FOUND",
  "REVISION_CONFLICT",
  "REVISION_NOT_FOUND",
  "HASH_MISMATCH",
  "ALREADY_ACTIVE",
  "INVALID_CONTENT",
]);

/** Map a structured MoA failure to its i18n key, keeping the panel fallback. */
export function moaPanelErrorKey(error: unknown, fallback: string): string {
  const code = errorCodeOf(error);
  if (code && KNOWN_ERROR_CODES.has(code)) return `moa.errors.${code}`;
  return fallback;
}

export type MoaPanelLoadOutcome =
  | {
      ok: true;
      summary: MoaExperienceSummary;
      /** Active policy snapshot; `null` means the built-in default policy. */
      policy: MoaPolicySnapshot | null;
      /** Failure of the policy read (summary still usable). */
      policyErrorKey: string | null;
    }
  | { ok: false; errorKey: string };

/**
 * Load the experience aggregate and the active policy. A missing active policy
 * (`NOT_FOUND`) is the documented built-in-default state, not an error; any
 * other policy read failure is reported next to the policy row without hiding
 * the aggregate.
 */
export async function loadMoaPanel(
  client: MoaPanelClient | undefined,
  query?: MoaExperienceQuery,
): Promise<MoaPanelLoadOutcome> {
  if (!client) return { ok: false, errorKey: "moa.errors.MOA_RPC_FAILED" };
  let summary: MoaExperienceSummary;
  try {
    summary = await client.experienceSummary(query ?? {});
  } catch (error) {
    return { ok: false, errorKey: moaPanelErrorKey(error, "moa.panel.loadFailed") };
  }
  let policy: MoaPolicySnapshot | null = null;
  let policyErrorKey: string | null = null;
  try {
    policy = await client.policyGet(MOA_PANEL_POLICY_KEY);
  } catch (error) {
    if (errorCodeOf(error) === "NOT_FOUND") {
      policy = null;
    } else {
      policyErrorKey = moaPanelErrorKey(error, "moa.panel.loadFailed");
    }
  }
  return { ok: true, summary, policy, policyErrorKey };
}

export type MoaRollbackOutcome =
  | { ok: true; policy: MoaPolicyRevisionResult }
  | { ok: false; errorKey: string; alreadyActive: boolean };

/** Roll the active consultation policy back to `targetRevision`. */
export async function rollbackMoaPolicy(
  client: MoaPanelClient | undefined,
  policyKey: string,
  targetRevision: number,
): Promise<MoaRollbackOutcome> {
  if (!client) {
    return { ok: false, errorKey: "moa.errors.MOA_RPC_FAILED", alreadyActive: false };
  }
  try {
    const policy = await client.policyRollback({ policyKey, targetRevision });
    return { ok: true, policy };
  } catch (error) {
    if (errorCodeOf(error) === "ALREADY_ACTIVE") {
      return { ok: false, errorKey: "moa.panel.rollbackAlreadyActive", alreadyActive: true };
    }
    return {
      ok: false,
      errorKey: moaPanelErrorKey(error, "moa.panel.rollbackFailed"),
      alreadyActive: false,
    };
  }
}

/**
 * The revision a rollback button targets: the previous revision of the active
 * policy. Revision 1 has nothing older to return to.
 */
export function rollbackTargetRevision(policy: MoaPolicySnapshot | null): number | null {
  if (!policy) return null;
  if (!Number.isSafeInteger(policy.revision) || policy.revision <= 1) return null;
  return policy.revision - 1;
}

export type MoaRollbackFlowResult =
  | { status: "cancelled" }
  | { status: "rolled_back"; policy: MoaPolicyRevisionResult; toastKey: "moa.panel.rollbackDone" }
  | { status: "failed"; errorKey: string; alreadyActive: boolean };

/**
 * The rollback button flow: ask for confirmation of the target revision first,
 * only then call `policyRollback`. Cancelling makes no RPC call.
 */
export async function confirmAndRollbackMoaPolicy(
  client: MoaPanelClient | undefined,
  policy: MoaPolicySnapshot | null,
  policyKey: string,
  confirm: (targetRevision: number) => boolean,
): Promise<MoaRollbackFlowResult> {
  const target = rollbackTargetRevision(policy);
  if (target === null) return { status: "cancelled" };
  if (!confirm(target)) return { status: "cancelled" };
  const outcome = await rollbackMoaPolicy(client, policyKey, target);
  if (!outcome.ok) {
    return { status: "failed", errorKey: outcome.errorKey, alreadyActive: outcome.alreadyActive };
  }
  return { status: "rolled_back", policy: outcome.policy, toastKey: "moa.panel.rollbackDone" };
}

/** Percentage value for `moa.panel.percent`, e.g. `0.7321` -> `"73.2"`. */
export function formatPanelPercent(rate: number): string {
  if (!Number.isFinite(rate)) return "0";
  return String(Number((Math.max(0, Math.min(1, rate)) * 100).toFixed(1)));
}

/** USD value for `moa.panel.costUsd`, with enough precision for per-call cost. */
export function formatPanelCost(costUsd: number): string {
  if (!Number.isFinite(costUsd)) return "0.0000";
  return costUsd.toFixed(4);
}

/** Milliseconds value for `moa.panel.durationMs`. */
export function formatPanelLatency(latencyMs: number): string {
  if (!Number.isFinite(latencyMs)) return "0";
  return String(Math.round(latencyMs));
}

/** Stable date-only rendering for `moa.panel.policyPublishedAt`. */
export function formatPanelPublishedAt(publishedAt: number | null): string {
  if (publishedAt === null || !Number.isFinite(publishedAt)) return "";
  const date = new Date(publishedAt);
  if (Number.isNaN(date.getTime())) return "";
  return date.toISOString().slice(0, 10);
}
