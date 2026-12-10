import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { REQUEST_IMAGE_BUDGET_BYTES } from "@pi-desktop/shared";
import {
  appendPromptFallbackPaths,
  preparePromptAttachments,
} from "../electron/main/prompt-attachments.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9z8AAAAASUVORK5CYII=",
  "base64",
);
const sessionId = "image-budget";

/** Two small, valid PNGs; the probe reads only the header, padding is size. */
async function fixture(t, padding = 0) {
  const root = await mkdtemp(join(tmpdir(), "pi-image-budget-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pasted = join(root, "data", "scratch", sessionId, "pasted");
  await mkdir(pasted, { recursive: true });
  const paths = [join(pasted, "pasted-a.png"), join(pasted, "pasted-b.png")];
  for (const path of paths) {
    await writeFile(path, Buffer.concat([png, Buffer.alloc(padding)]));
  }
  const attachments = paths.map((path, index) => ({
    path,
    name: `pasted-${index === 0 ? "a" : "b"}.png`,
    kind: "image",
    mimeType: "image/png",
  }));
  return { data: join(root, "data"), attachments, size: png.byteLength + padding };
}

test("images that fit the default budget are inlined as before", async (t) => {
  const { data, attachments } = await fixture(t);
  const prepared = await preparePromptAttachments(
    data,
    sessionId,
    undefined,
    attachments,
    true,
    "two screenshots",
  );
  assert.equal(prepared.length, 2);
  for (const item of prepared) {
    assert.ok(item.inlineData, "inside the budget an image keeps its bytes");
    assert.equal(item.message.mimeType, "image/png");
  }
  assert.ok(REQUEST_IMAGE_BUDGET_BYTES > png.byteLength * 2);
});

test("an image past the remaining budget is re-encoded into it", async (t) => {
  const { data, attachments, size } = await fixture(t);
  const downscaled = Buffer.from("downscaled");
  const calls = [];
  const prepared = await preparePromptAttachments(
    data,
    sessionId,
    undefined,
    attachments,
    true,
    "two screenshots",
    {
      imageBudgetBytes: size + 8,
      downscaleImage: (bytes, maxBytes) => {
        calls.push({ bytes: bytes.byteLength, maxBytes });
        return { bytes: downscaled, mimeType: "image/jpeg" };
      },
    },
  );
  // The first image keeps its bytes; the second is re-encoded into the 8 left.
  assert.equal(prepared[0].inlineData, png.toString("base64"));
  assert.deepEqual(calls, [{ bytes: size, maxBytes: 8 }]);
  assert.equal(prepared[1].inlineData, downscaled.toString("base64"));
  // A re-encoded image travels as JPEG even though its file is a PNG.
  assert.equal(prepared[1].message.mimeType, "image/jpeg");
  // The recorded file size stays the original: the transcript reports the file.
  assert.equal(prepared[1].message.size, size);
});

test("an image the downscaler cannot fit takes its path fallback", async (t) => {
  const { data, attachments, size } = await fixture(t);
  const prepared = await preparePromptAttachments(
    data,
    sessionId,
    undefined,
    attachments,
    true,
    "two screenshots",
    {
      imageBudgetBytes: size + 8,
      downscaleImage: () => undefined,
    },
  );
  assert.equal(prepared[1].inlineData, undefined);
  assert.ok(prepared[1].message.ref.startsWith("attachments/"));
  assert.ok(
    appendPromptFallbackPaths("two screenshots", prepared).includes(
      prepared[1].fallbackPath,
    ),
  );
});

test("a spent budget inlines nothing and names every path", async (t) => {
  const { data, attachments } = await fixture(t);
  const prepared = await preparePromptAttachments(
    data,
    sessionId,
    undefined,
    attachments,
    true,
    "two screenshots",
    { imageBudgetBytes: 0, downscaleImage: () => undefined },
  );
  for (const item of prepared) assert.equal(item.inlineData, undefined);
  const content = appendPromptFallbackPaths("two screenshots", prepared);
  for (const item of prepared) assert.ok(content.includes(item.fallbackPath));
});