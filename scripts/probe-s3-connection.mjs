#!/usr/bin/env node
/**
 * Reproduce the Cloud sync connection probe against a real bucket.
 *
 * The app's "test connection" is the only thing that can answer whether a
 * backend honors conditional writes, and that answer lives in a transient UI
 * string. This script runs the exact same host call, so the raw error code is
 * printable — and it reads credentials from the environment, so a key never has
 * to be pasted into a chat or committed.
 *
 * Usage:
 *   PI_OSS_AK=... PI_OSS_SK=... node scripts/probe-s3-connection.mjs
 *
 * Optional overrides (defaults match an Aliyun OSS bucket in cn-beijing):
 *   PI_OSS_ENDPOINT, PI_OSS_REGION, PI_OSS_BUCKET, PI_OSS_PREFIX,
 *   PI_OSS_PATH_STYLE=1, PI_DESKTOP_HOST_BIN
 *
 * Exit codes: 0 probe passed, 1 probe failed, 2 missing credentials.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Host, resolveHostBinary } from "./e2e/host.mjs";

const accessKeyId = process.env.PI_OSS_AK;
const secretAccessKey = process.env.PI_OSS_SK;
if (!accessKeyId || !secretAccessKey) {
  console.error(
    "missing credentials: set PI_OSS_AK and PI_OSS_SK (the secret is never printed)",
  );
  process.exit(2);
}

const input = {
  endpoint: process.env.PI_OSS_ENDPOINT ?? "https://oss-cn-beijing.aliyuncs.com",
  region: process.env.PI_OSS_REGION ?? "oss-cn-beijing",
  bucket: process.env.PI_OSS_BUCKET ?? "pi-desktop",
  prefix: process.env.PI_OSS_PREFIX ?? "vault",
  accessKeyId,
  secretAccessKey,
  pathStyle: process.env.PI_OSS_PATH_STYLE === "1",
  mode: "sync",
  automaticSync: false,
  deviceLabel: "probe",
  categories: {},
  includeSecrets: false,
  includeMemory: false,
};

const dataRoot = await mkdtemp(join(tmpdir(), "pi-s3-probe-"));
const host = new Host(resolveHostBinary(), join(dataRoot, "data"), { quiet: true });
let exitCode = 1;
try {
  await host.start();
  console.log(
    "PROBE_TARGET",
    JSON.stringify({
      endpoint: input.endpoint,
      region: input.region,
      bucket: input.bucket,
      prefix: input.prefix,
      pathStyle: input.pathStyle,
      accessKeyId: `${accessKeyId.slice(0, 8)}…`,
    }),
  );
  try {
    const result = await host.call("configSync.test", input, 60_000);
    console.log("PROBE_OK", JSON.stringify(result));
    exitCode = 0;
  } catch (error) {
    // The host surfaces the raw code, e.g.
    // "CONFIG_SYNC_UNSUPPORTED: S3 storage did not prove reliable conditional writes"
    console.log("PROBE_FAILED", String(error?.message ?? error));
  }
} finally {
  await host.stop().catch(() => {});
  await rm(dataRoot, { recursive: true, force: true });
}
process.exit(exitCode);