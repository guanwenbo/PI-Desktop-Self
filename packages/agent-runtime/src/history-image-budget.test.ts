import { describe, expect, it } from "vitest";
import { REQUEST_IMAGE_BUDGET_BYTES } from "@pi-desktop/shared";
import {
  defaultHistoryImageBudget,
  MIN_USEFUL_HISTORY_IMAGE_BYTES,
  nextHistoryImageBudget,
} from "./history-image-budget.js";

describe("history image budget after a size refusal", () => {
  it("starts at the request's own image budget", () => {
    expect(defaultHistoryImageBudget()).toBe(REQUEST_IMAGE_BUDGET_BYTES);
  });

  it("halves until no image is worth inlining", () => {
    const sequence = [defaultHistoryImageBudget()];
    while (sequence.at(-1)! > 0) sequence.push(nextHistoryImageBudget(sequence.at(-1)!));
    expect(sequence).toEqual([
      6 * 1024 * 1024,
      3 * 1024 * 1024,
      1536 * 1024,
      768 * 1024,
      384 * 1024,
      0,
    ]);
  });

  it("collapses to zero instead of shaving a tiny remainder", () => {
    // 384 KiB halves to 192 KiB, which cannot carry a useful image.
    expect(nextHistoryImageBudget(384 * 1024)).toBe(0);
    expect(nextHistoryImageBudget(MIN_USEFUL_HISTORY_IMAGE_BYTES)).toBe(0);
    expect(nextHistoryImageBudget(0)).toBe(0);
    expect(nextHistoryImageBudget(-1)).toBe(0);
  });

  it("never grows a budget", () => {
    for (const budget of [0, 512, 1024 * 1024, REQUEST_IMAGE_BUDGET_BYTES]) {
      expect(nextHistoryImageBudget(budget)).toBeLessThanOrEqual(budget);
    }
  });
});