/**
 * Byte-side ceiling for one outgoing provider request body.
 *
 * The runtime used to only *observe* the size: `captureProviderResponse`
 * measures `init.body` after the fact and reports it as `details.requestBytes`,
 * so an oversized body still cost a full round trip and came back as a gateway
 * 400 (`4014`, "客户端请求反序列化失败"). Nothing bounded it, because the context
 * budget counts tokens while a long pasted-image history is charged a flat
 * estimate per image and grows the transport body instead — two meters that
 * never met.
 *
 * This wrapper is the gate on the byte meter. It reads the already-serialized
 * body before dispatch and refuses the request locally, so the failure is a
 * local, terminal `REQUEST_TOO_LARGE` instead of a provider round trip that
 * cannot succeed. It must wrap *outside* `captureProviderResponse`: a rejection
 * produced by this policy must not be recorded as a transport failure, which
 * would feed the per-origin dispatcher-rebuild counter.
 */

import type { FetchFunction } from "@earendil-works/pi-ai";

/**
 * Ceiling for one serialized provider request body.
 *
 * A policy value, not a discovered gateway limit: a 14 MB body is known to be
 * rejected while ordinary turns stay far below, so the ceiling sits under that
 * observation with room for estimator drift. Image inlining derives its own
 * budget from this number, so raising this number is the only place that moves
 * both.
 */
export const MAX_PROVIDER_REQUEST_BYTES = 10 * 1024 * 1024;

export const REQUEST_BODY_TOO_LARGE_CODE = "REQUEST_TOO_LARGE";

/**
 * Serialized request body size, without ever inspecting the body: only the byte
 * length is retained, never the content. Shared by the pre-dispatch gate and the
 * post-hoc response capture so the two meters can never disagree.
 */
export function serializedBodyBytes(body: unknown): number | undefined {
  if (typeof body === "string") return Buffer.byteLength(body, "utf8");
  if (body instanceof ArrayBuffer) return body.byteLength;
  if (ArrayBuffer.isView(body)) return body.byteLength;
  if (typeof Blob !== "undefined" && body instanceof Blob) return body.size;
  return undefined;
}

/**
 * The refusal this module raises. It carries sizes only, so it is safe to log,
 * to classify, and to show beside a localized message.
 */
export class RequestBodyTooLargeError extends Error {
  readonly code = REQUEST_BODY_TOO_LARGE_CODE;
  readonly requestBytes: number;
  readonly limitBytes: number;

  constructor(requestBytes: number, limitBytes: number) {
    super(
      `${REQUEST_BODY_TOO_LARGE_CODE}: request body ${requestBytes} bytes exceeds the ${limitBytes} byte limit`,
    );
    this.name = "RequestBodyTooLargeError";
    this.requestBytes = requestBytes;
    this.limitBytes = limitBytes;
  }
}

export function isRequestBodyTooLargeError(
  value: unknown,
): value is RequestBodyTooLargeError {
  return value instanceof RequestBodyTooLargeError;
}

/**
 * Wrap a provider `fetch` with the pre-dispatch gate.
 *
 * A body whose size cannot be measured (a stream, or an adapter that hands the
 * request over without an `init`) passes through unchanged: refusing an
 * unmeasured request would trade a real round trip for a guess.
 */
export function withRequestBodyLimit(
  fetchFn: FetchFunction,
  limitBytes: number = MAX_PROVIDER_REQUEST_BYTES,
): FetchFunction {
  return async (input, init) => {
    const requestBytes = serializedBodyBytes(init?.body);
    if (requestBytes !== undefined && requestBytes > limitBytes) {
      throw new RequestBodyTooLargeError(requestBytes, limitBytes);
    }
    return fetchFn(input, init);
  };
}