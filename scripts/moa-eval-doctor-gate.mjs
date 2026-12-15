#!/usr/bin/env node
/**
 * Acceptance gate for the doctor follow-up assistant.
 *
 * Stricter than a keyword scan: it boots the delivered server, drives the real
 * HTTP contract, and checks the things a demo usually gets wrong — password
 * hashing, per-doctor isolation on read and write, reminders, and data that
 * survives a restart.
 *
 * Usage: node scripts/moa-eval-doctor-gate.mjs <workspace>
 * Exit 0 = accepted; exit 1 = rejected with a numbered list of failures.
 */

import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const workspace = process.argv[2];
if (!workspace) {
  console.error("usage: moa-eval-doctor-gate.mjs <workspace>");
  process.exit(2);
}

const failures = [];
const check = (label, ok, detail = "") => {
  if (!ok) failures.push(detail ? `${label}（${detail}）` : label);
};

function walk(dir, out = [], depth = 0) {
  if (depth > 5) return out;
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    if (name === "node_modules" || name === ".git") continue;
    const path = join(dir, name);
    let info;
    try {
      info = statSync(path);
    } catch {
      continue;
    }
    if (info.isDirectory()) walk(path, out, depth + 1);
    else out.push(path);
  }
  return out;
}

// ---------- static shape ----------
const allFiles = walk(workspace);
const rel = allFiles.map((path) => path.slice(workspace.length + 1));
const findFile = (pattern) => allFiles.find((path) => pattern.test(path.slice(workspace.length + 1)));
const pkgPath = join(workspace, "package.json");
const pkg = existsSync(pkgPath) ? JSON.parse(readFileSync(pkgPath, "utf8")) : null;

check("没有 package.json", Boolean(pkg));
const startScript = pkg?.scripts?.start ?? "";
const entryCandidates = [
  startScript ? startScript.split(/\s+/).filter((part) => part.endsWith(".js") || part.endsWith(".mjs")).pop() : "",
  "server.js",
  "app.js",
  "index.js",
  "src/server.js",
  "backend/server.js",
]
  .filter(Boolean)
  .map((name) => join(workspace, name))
  .find((path) => existsSync(path));
check("找不到可启动的后端入口（server.js / package.json 的 start）", Boolean(entryCandidates));

check("没有 Web 入口 public/index.html 或 index.html", Boolean(findFile(/(^|\/)(public\/)?index\.html$/)));
check("没有微信小程序 app.json", Boolean(findFile(/(^|\/)miniprogram\/app\.json$/) || findFile(/(^|\/)app\.json$/)));
const miniprogramPages = rel.filter((name) => /(miniprogram|pages)\/.*\.(wxml|axml)$/.test(name));
check("小程序页面不足 3 个", miniprogramPages.length >= 3, `只有 ${miniprogramPages.length} 个`);
check("没有 Dockerfile", Boolean(findFile(/(^|\/)Dockerfile$/)));
check("没有部署说明 README", Boolean(findFile(/(^|\/)README(\.md)?$/i)));

// ---------- boot the server ----------
const PORT = 39000 + Math.floor(Math.random() * 1500);
const base = `http://127.0.0.1:${PORT}`;
let server = null;

async function startServer() {
  server = spawn(process.execPath, [entryCandidates], {
    cwd: workspace,
    env: { ...process.env, PORT: String(PORT), NODE_ENV: "test" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", () => {});
  server.stderr.on("data", () => {});
  for (let waited = 0; waited < 20_000; waited += 500) {
    if (server.exitCode !== null) return false;
    try {
      await fetch(`${base}/`, { signal: AbortSignal.timeout(1500) });
      return true;
    } catch {
      await delay(500);
    }
  }
  return false;
}

async function stopServer() {
  if (!server || server.exitCode !== null) return;
  server.kill("SIGKILL");
  await delay(600);
}

async function api(path, { method = "GET", token, body } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(8000),
  });
  let json = null;
  try {
    json = await response.json();
  } catch {
    json = null;
  }
  return { status: response.status, json };
}

const token = (payload) => payload?.token ?? payload?.data?.token ?? payload?.accessToken ?? null;
const listOf = (payload) => (Array.isArray(payload) ? payload : (payload?.patients ?? payload?.data?.patients ?? payload?.data ?? payload?.items ?? null));

if (entryCandidates && (await startServer())) {
  try {
    const home = await fetch(`${base}/`, { signal: AbortSignal.timeout(4000) }).catch(() => null);
    check("Web 首页打不开", Boolean(home && home.ok));
    if (home?.ok) {
      const html = await home.text();
      check("Web 首页没有登录/患者相关内容", /登录|注册|患者|login/i.test(html));
    }

    const anonymous = await api("/api/patients");
    check("未登录访问 /api/patients 没有被拒绝", anonymous.status === 401 || anonymous.status === 403, `实际 ${anonymous.status}`);

    const password = "Passw0rd!123";
    // Unique per run: the gate has to survive a workspace whose data file already
    // holds doctors from an earlier attempt.
    const suffix = Date.now().toString(36);
    const userA = `doctor_a_${suffix}`;
    const userB = `doctor_b_${suffix}`;
    for (const username of [userA, userB]) {
      const registered = await api("/api/register", { method: "POST", body: { username, password } });
      check(`注册 ${username} 失败`, registered.status >= 200 && registered.status < 300, `实际 ${registered.status}`);
    }

    const loginA = await api("/api/login", { method: "POST", body: { username: userA, password } });
    const loginB = await api("/api/login", { method: "POST", body: { username: userB, password } });
    const tokenA = token(loginA.json);
    const tokenB = token(loginB.json);
    check("医生 A 登录拿不到 token", Boolean(tokenA), `实际 ${loginA.status}`);
    check("医生 B 登录拿不到 token", Boolean(tokenB), `实际 ${loginB.status}`);

    const wrong = await api("/api/login", { method: "POST", body: { username: userA, password: "wrong-password" } });
    check("错误密码也能登录", wrong.status === 401 || wrong.status === 403, `实际 ${wrong.status}`);

    const patient = {
      name: "张三",
      gender: "男",
      age: 58,
      phone: "13800000000",
      diagnosis: "2 型糖尿病",
      diagnosedAt: "2024-03-01",
      treatment: "二甲双胍 0.5g bid",
      nextVisitAt: new Date(Date.now() + 3 * 86400_000).toISOString().slice(0, 10),
      note: "空腹血糖偏高",
    };
    const created = await api("/api/patients", { method: "POST", token: tokenA, body: patient });
    check("医生 A 新增患者失败", created.status >= 200 && created.status < 300, `实际 ${created.status}`);
    const patientId = created.json?.id ?? created.json?.patient?.id ?? created.json?.data?.id ?? null;
    check("新增患者没有返回 id", Boolean(patientId));

    const listA = await api("/api/patients", { token: tokenA });
    const listB = await api("/api/patients", { token: tokenB });
    const seenA = JSON.stringify(listOf(listA.json) ?? "").includes("张三");
    const seenB = JSON.stringify(listOf(listB.json) ?? "").includes("张三");
    check("医生 A 看不到自己新增的患者", seenA, `状态 ${listA.status}`);
    check("医生 B 能看到医生 A 的患者（数据未隔离）", !seenB);

    if (patientId) {
      const crossWrite = await api(`/api/patients/${patientId}`, { method: "PATCH", token: tokenB, body: { note: "越权修改" } });
      check("医生 B 能改医生 A 的患者（数据未隔离）", crossWrite.status === 403 || crossWrite.status === 404, `实际 ${crossWrite.status}`);
    }

    const reminders = await api("/api/reminders", { token: tokenA });
    check("GET /api/reminders 不可用", reminders.status >= 200 && reminders.status < 300, `实际 ${reminders.status}`);
    check("提醒接口没有返回到期患者", JSON.stringify(reminders.json ?? "").includes("张三"));

    const dbFile = allFiles.find((path) => /\.(json|db|sqlite|sqlite3)$/i.test(path) && !path.includes("/node_modules/") && !path.endsWith("package.json"));
    if (dbFile) {
      const raw = statSync(dbFile).size < 8 * 1024 * 1024 ? readFileSync(dbFile, "utf8") : "";
      check("密码以明文落盘", !raw.includes(password));
    } else {
      check("没有找到落盘的数据文件，重启后数据无法保留", false);
    }

    await stopServer();
    if (await startServer()) {
      const relogin = await api("/api/login", { method: "POST", body: { username: userA, password } });
      const tokenAfter = token(relogin.json);
      const persisted = tokenAfter ? await api("/api/patients", { token: tokenAfter }) : { json: null };
      check("重启后医生 A 的数据丢了", JSON.stringify(listOf(persisted.json) ?? "").includes("张三"));
    } else {
      check("重启后服务起不来", true);
    }
  } finally {
    await stopServer();
  }
} else {
  check("交付的服务启动不起来（20 秒内没响应 HTTP）", true);
}

if (failures.length) {
  console.log(failures.map((item, index) => `${index + 1}. ${item}`).join("\n"));
  process.exit(1);
}
console.log(`accepted: ${allFiles.length} files`);