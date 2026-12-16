/**
 * Host-owned one-shot completion behind the plugin `agent.complete` API. No
 * session history is implied: the caller supplies the full Context and tools
 * stay empty.
 */

import type {
  Api,
  AssistantMessageEventStream,
  Context,
  Model,
  SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { addUsage, type MessageUsage, type ThinkingLevel } from "@pi-desktop/shared";
import { accountModelStream } from "./request-usage.js";
import { requestThinkingLevel } from "./thinking-level.js";
import { classifyAgentError } from "./agent-errors.js";
import { clampOutputToContext } from "./output-cap.js";
import { assistantContent, usageFromPi } from "./agent-messages.js";
import {
  buildProviderModel,
  copilotRequestHeaders,
  createProviderModels,
  providerRequestFetch,
  type RuntimeProviderConfig,
} from "./provider-binding.js";
import {
  openCodeEndpointFromProvider,
  withOpenCodeSessionHeaders,
} from "./opencode-session-headers.js";
import { withSessionAffinityOptions } from "./session-affinity.js";
import { mergeProviderHeaders, withProviderHeaders } from "./provider-headers.js";
import {
  withProviderFetchFailure,
  type ProviderFetchFailure,
} from "./provider-transport-recovery.js";
import {
  captureProviderResponse,
  createProviderRetryStream,
  PROVIDER_RATE_LIMIT_MAX_RETRIES,
  PROVIDER_TRANSIENT_MAX_RETRIES,
  isTransientProviderRetryCode,
  withStreamIdleTimeout,
} from "./provider-retry.js";

export type OneShotCompleteStream = (
  model: Model<Api>,
  context: Context,
  options?: SimpleStreamOptions,
) => AssistantMessageEventStream;

export type OneShotCompleteOptions = {
  signal?: AbortSignal;
  stream?: OneShotCompleteStream;
  /** Optional hard cap for callers whose response schema has a small bound. */
  maxOutputTokens?: number;
  emptyErrorCode?: string;
  emptyErrorMessage?: string;
  /** Conversation id forwarded to OpenCode as `x-opencode-session`. */
  sessionId?: string;
  /**
   * Zero-event idle budget for the provider stream, the same watchdog the
   * agent loop applies to its own requests. `0` disables it.
   */
  idleTimeoutMs?: number;
};

export type OneShotCompleteResult = {
  text: string;
  usage?: MessageUsage;
};

function completeError(
  code: string,
  message: string,
  details?: Record<string, unknown>,
  retriable = false,
): Error & { errorCode: string; data?: Record<string, unknown> } {
  return Object.assign(new Error(message), {
    errorCode: code,
    data: { ...(details ?? {}), errorCode: code, retriable },
  });
}

/**
 * Run one independent completion with the caller's context and no tools.
 * Provider setup retries follow the same controller as the agent runtime.
 */
export async function completeOneShot(
  provider: RuntimeProviderConfig,
  context: Context,
  thinkingLevel: ThinkingLevel,
  options: OneShotCompleteOptions = {},
): Promise<OneShotCompleteResult> {
  const model = buildProviderModel(provider);
  const models = createProviderModels(provider, model);
  const streamSimple =
    options.stream ??
    ((requestModel, requestContext, streamOptions) =>
      models.streamSimple(requestModel, requestContext, streamOptions));
  let usage: MessageUsage | undefined;
  let providerStatus: number | undefined;
  let providerHeaders: Record<string, string> | undefined;
  let providerFailure: ProviderFetchFailure | undefined;
  let transientRetryAttempt = 0;
  let rateLimitRetryAttempt = 0;
  const idleTimeoutMs = options.idleTimeoutMs ?? 0;

  const requestOptions: SimpleStreamOptions = withProviderHeaders(
    withOpenCodeSessionHeaders(
      {
        maxTokens: clampOutputToContext(
          model,
          context,
          options.maxOutputTokens === undefined
            ? undefined
            : Math.min(model.maxTokens, Math.max(1, Math.floor(options.maxOutputTokens))),
        ),
        ...(options.signal ? { signal: options.signal } : {}),
        maxRetries: 0,
        reasoning: requestThinkingLevel(model, thinkingLevel),
        fetch: providerRequestFetch(
          model.api,
          captureProviderResponse(undefined, (response, _requestBytes, failure) => {
            providerStatus = response?.status;
            providerHeaders = response?.headers;
            providerFailure = failure;
          }),
          provider.authKind,
        ),
      },
      {
        ...openCodeEndpointFromProvider(provider, model),
        sessionId: options.sessionId,
      },
    ),
    mergeProviderHeaders(
      copilotRequestHeaders(provider, context),
      provider.headers,
    ),
    model.api,
  );
  // A one-shot call spends the session's credential like any turn does, so it
  // carries the session id too; a caller that supplies none keeps an unkeyed
  // request, and an endpoint that is not stamped is returned unchanged.
  const sessionOptions = withSessionAffinityOptions(requestOptions, {
    provider,
    api: model.api,
    baseUrl: model.baseUrl,
    sessionId: options.sessionId,
  });
  const stream = createProviderRetryStream(
    model,
    context,
    sessionOptions,
    (retryOptions) => {
      // Each network attempt owns its idle clock and abort signal, exactly as
      // the agent loop does: deliberate backoff between attempts must not look
      // like a stalled provider stream, and a stall is a retriable attempt
      // failure rather than the end of the whole call.
      const attempt = (streamOptions: SimpleStreamOptions) =>
        accountModelStream(model, () => streamSimple(model, context, streamOptions), {
          providerId: provider.id, nativeCost: provider.modelConfig?.nativeCost,
          onUsage: attemptUsage => { usage = addUsage(usage, attemptUsage); },
        });
      if (idleTimeoutMs <= 0) return attempt(retryOptions);
      const stallAbort = new AbortController();
      const timedOptions: SimpleStreamOptions = {
        ...retryOptions,
        signal: AbortSignal.any([
          ...(retryOptions.signal ? [retryOptions.signal] : []),
          stallAbort.signal,
        ]),
      };
      return withStreamIdleTimeout(attempt(timedOptions), model, idleTimeoutMs, () => stallAbort.abort());
    },
    {
      claim: (error, phase) => {
        if (phase !== "request" || !error.retriable) return undefined;
        if (error.code === "PROVIDER_RATE_LIMITED") {
          if (rateLimitRetryAttempt >= PROVIDER_RATE_LIMIT_MAX_RETRIES) {
            return undefined;
          }
          rateLimitRetryAttempt += 1;
          return rateLimitRetryAttempt;
        }
        if (!isTransientProviderRetryCode(error.code)) return undefined;
        if (transientRetryAttempt >= PROVIDER_TRANSIENT_MAX_RETRIES) {
          return undefined;
        }
        transientRetryAttempt += 1;
        return transientRetryAttempt;
      },
      headers: () => providerHeaders,
      status: () => providerStatus,
      failure: () => providerFailure,
    },
  );
  const result = await stream.result();

  // Every finished attempt can still have billed tokens; carry the usage on
  // error paths so callers account for them instead of losing them.
  const attemptUsage = usage ?? usageFromPi(result.usage);
  if (result.stopReason === "aborted") {
    throw completeError(
      "TURN_ABORTED",
      "The completion was aborted.",
      attemptUsage ? { usage: attemptUsage } : undefined,
    );
  }
  if (result.stopReason === "error") {
    const classified = withProviderFetchFailure(
      classifyAgentError(result.errorMessage || "Completion failed."),
      providerFailure,
    );
    throw completeError(
      classified.code,
      classified.message,
      {
        ...(classified.details ?? {}),
        ...(attemptUsage ? { usage: attemptUsage } : {}),
      },
      classified.retriable,
    );
  }

  const text = assistantContent(result.content).text.trim();
  const completeUsage = attemptUsage;
  if (!text) {
    // Carry the attempt's usage so a caller that retries or gives up can still
    // account for the paid request.
    throw completeError(
      options.emptyErrorCode ?? "EMPTY_COMPLETION",
      options.emptyErrorMessage ?? "The model returned no text.",
      completeUsage ? { usage: completeUsage } : undefined,
    );
  }
  return { text, usage: completeUsage };
}
