/**
 * Maximum raw image size that may be embedded in a provider request.
 *
 * MiniMax's OpenAI-compatible endpoint accepts one image up to 10 MB. Keep
 * the bound decimal and shared by Electron main and the sidecar so a replay
 * cannot take a different transport path from a fresh prompt.
 */
export const MAX_INLINE_IMAGE_BYTES = 10_000_000;

/**
 * Aggregate raw image bytes one provider request may inline.
 *
 * The request has a byte ceiling as well as a token budget (spec
 * `03-runtime/08-error-codes.md` §4). Base64 inflates raw bytes by 4/3, so 6 MB
 * of images becomes ~8 MB of body and leaves ~2 MB for text, tool schemas and
 * the envelope under the 10 MiB ceiling. Restored history and a fresh prompt
 * charge this same budget, so a long pasted-image session cannot grow the body
 * past the ceiling one image at a time.
 */
export const REQUEST_IMAGE_BUDGET_BYTES = 6 * 1024 * 1024;

/**
 * Maximum aggregate raw image bytes inlined into V8 memory during history restoration.
 * Bounds total base64 memory footprint to protect against sidecar heap exhaustion (#1077).
 */
export const MAX_INLINED_IMAGE_HISTORY_BYTES = 30_000_000;
