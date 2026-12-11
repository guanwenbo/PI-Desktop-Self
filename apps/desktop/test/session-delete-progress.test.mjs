import assert from "node:assert/strict";
import test from "node:test";
import {
  claimSessionDeletes,
  runSessionDeletes,
} from "../src/hooks/use-session-delete-progress.ts";

test("a second request for a row already being deleted owns nothing", () => {
  const inFlight = new Set();
  assert.deepEqual(claimSessionDeletes(inFlight, ["a", "b"]), ["a", "b"]);
  // The same rows again while the first request is still running.
  assert.deepEqual(claimSessionDeletes(inFlight, ["a", "b"]), []);
  // A new row alongside the running ones still starts.
  assert.deepEqual(claimSessionDeletes(inFlight, ["a", "c"]), ["c"]);
  assert.deepEqual([...inFlight], ["a", "b", "c"]);
});

test("deletes run one at a time and release every claim", async () => {
  const inFlight = new Set(claimSessionDeletes(new Set(), ["a", "b"]));
  const order = [];
  const deleted = await runSessionDeletes(["a", "b"], inFlight, async (id) => {
    order.push(id);
  });
  assert.deepEqual(order, ["a", "b"]);
  assert.deepEqual(deleted, ["a", "b"]);
  assert.equal(inFlight.size, 0);
});

test("a reported failure is skipped and does not block the next delete", async () => {
  const inFlight = new Set(claimSessionDeletes(new Set(), ["a", "b", "c"]));
  const failures = [];
  const deleted = await runSessionDeletes(["a", "b", "c"], inFlight, async (id) => {
    if (id === "b") throw new Error("busy");
  }, (error) => failures.push(error));
  assert.deepEqual(deleted, ["a", "c"]);
  assert.equal(failures.length, 1);
  assert.equal(inFlight.size, 0);
});

test("an unreported failure rejects and still releases the claims", async () => {
  const inFlight = new Set(claimSessionDeletes(new Set(), ["a", "b"]));
  await assert.rejects(
    runSessionDeletes(["a", "b"], inFlight, async (id) => {
      if (id === "a") throw new Error("busy");
    }),
    /busy/,
  );
  assert.equal(inFlight.size, 0);
});