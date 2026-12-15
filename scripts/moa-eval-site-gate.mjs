#!/usr/bin/env node
/**
 * Acceptance gate for the "doctor manages patients" build task.
 *
 * Every check below restates a requirement given to the agent, so a failure is
 * a real shortfall and not a guess about implementation shape. Static checks
 * plus one real HTTP round trip; no dependency install, no build step.
 *
 * Usage: node scripts/moa-eval-site-gate.mjs <workspace>
 * Exit 0 = accepted; exit 1 = rejected with a numbered list of what is missing.
 */

import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const workspace = process.argv[2];
if (!workspace) {
  console.error("usage: moa-eval-site-gate.mjs <workspace>");
  process.exit(2);
}

function walk(dir, out = [], depth = 0) {
  if (depth > 4) return out;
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
    else if (/\.(html?|js|mjs|cjs|jsx|ts|tsx|css|json|md)$/.test(name) && info.size < 512 * 1024) out.push(path);
  }
  return out;
}

const files = walk(workspace);
const text = files.map((file) => readFileSync(file, "utf8")).join("\n");
const lower = text.toLowerCase();
const entries = ["index.html", "public/index.html", "www/index.html", "app/index.html"];
const entry = entries.map((name) => join(workspace, name)).find((path) => existsSync(path));

const failures = [];
const check = (label, ok) => {
  if (!ok) failures.push(label);
};

check("缺少可在浏览器直接打开的入口页面（index.html）", Boolean(entry));
check("界面上没有「患者/病人」", /患者|病人|patient/i.test(text));
check("没有新增患者入口", /新增|添加|新建|\badd\b/i.test(text));
check("没有编辑患者能力", /编辑|修改|\bedit\b/i.test(text));
check("没有删除患者能力", /删除|\bdelete\b|\bremove\b/i.test(text));
check("患者字段缺「姓名」", /姓名/.test(text));
check("患者字段缺「性别」", /性别/.test(text));
check("患者字段缺「年龄」", /年龄/.test(text));
check("患者字段缺「主诉/诊断/病历」", /诊断|主诉|病历/.test(text));
check("没有搜索或筛选", /搜索|筛选|search|filter/i.test(text));
check(
  "刷新后数据会丢：既没有浏览器本地存储，也没有后端接口",
  /localstorage|indexeddb|sessionstorage|fetch\(|xmlhttprequest/.test(lower),
);

// One real HTTP round trip: the site has to be openable, not merely present.
if (entry) {
  const port = 34567 + Math.floor(Math.random() * 2000);
  const server = spawn("python3", ["-m", "http.server", String(port), "--bind", "127.0.0.1"], { cwd: workspace, stdio: "ignore" });
  try {
    await delay(1200);
    const response = await fetch(`http://127.0.0.1:${port}/${entry.slice(workspace.length + 1)}`);
    const body = await response.text();
    check(`入口页返回 HTTP ${response.status}`, response.ok);
    check("入口页 HTML 里没有患者相关内容", /患者|病人|patient/i.test(body));
  } catch (error) {
    failures.push(`无法通过 HTTP 打开入口页：${error.message}`);
  } finally {
    server.kill("SIGKILL");
  }
}

if (failures.length) {
  console.log(failures.map((item, index) => `${index + 1}. ${item}`).join("\n"));
  process.exit(1);
}
console.log(`accepted: ${files.length} files, entry ${entry.slice(workspace.length + 1)}`);