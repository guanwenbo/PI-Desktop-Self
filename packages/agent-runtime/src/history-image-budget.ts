/**
 * Per-session history-image budget after a request was refused for size.
 *
 * A refused body is evidence rather than a guess: the same restore would build
 * at least the same bytes again, so the next attempt inlines half as many
 * history images and keeps halving until it inlines none. Restored history is
 * the part of the body a retry can shrink without changing what the user typed —
 * which is why this lives next to the request ceiling instead of next to the
 * composer.
 */

import { REQUEST_IMAGE_BUDGET_BYTES } from "@pi-desktop/shared";

/** Below this the leftover budget is not worth an image; paths are clearer. */
export const MIN_USEFUL_HISTORY_IMAGE_BYTES = 256 * 1024;

/** The budget a session starts with, before any size refusal. */
export function defaultHistoryImageBudget(): number {
  return REQUEST_IMAGE_BUDGET_BYTES;
}

/**
 * Halve the budget after a size refusal, collapsing to zero once the remainder
 * cannot carry an image: 6 MiB → 3 → 1.5 → 768 KiB → 384 KiB → 0.
 */
export function nextHistoryImageBudget(current: number): number {
  const halved = Math.floor(Math.max(0, current) / 2);
  return halved < MIN_USEFUL_HISTORY_IMAGE_BYTES ? 0 : halved;
}