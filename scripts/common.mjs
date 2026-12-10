// 公共工具：状态、复核、浏览器操作、文件
// 所有节点通过 import 使用；不依赖任何固定账号/路径。

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

// 自动定位：脚本在 <skill_root>/scripts/ 下，skill 根目录为其父目录
export const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const SKILL_ROOT = path.dirname(SCRIPT_DIR);
export const DEFAULT_TASK_FILE = path.join(SKILL_ROOT, "state", "_current.json");

export const NODE_IDS = ["N0", "N1", "N2", "N3", "N4", "N5"];

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) { out[key] = next; i++; }
    else out[key] = true;
  }
  return out;
}

export function requireParams(args, names) {
  const missing = names.filter((n) => args[n] === undefined || args[n] === "");
  if (missing.length) throw new Error("缺少必填参数: " + missing.join(", "));
}

export function listParam(args, name) {
  if (!args[name]) return [];
  return String(args[name]).split(",").map((s) => s.trim()).filter(Boolean);
}

export const runId = (date, account) => `${date}_${account}`;

export function stateDir(root, date, account) {
  const d = path.join(root, "state", runId(date, account));
  fs.mkdirSync(d, { recursive: true });
  return d;
}

// 账号级隔离目录：跨天共享的数据（已发布清单等）按账号分开存放，账号之间不共享任何记录
export function accountDir(root, account) {
  const d = path.join(root, "state", "_accounts", String(account));
  fs.mkdirSync(d, { recursive: true });
  return d;
}

export function launchedListFile(root, account) {
  return path.join(accountDir(root, account), "launched_products.json");
}

// ---- 详情页 shortId 映射 ----
// 详情页 URL 用的是 shortId，不是 product_id；两者完全不同，混用会打开空页面且不报错。
export const detailUrlOf = (shortId) =>
  "https://buyin.jinritemai.com/dashboard/merch-picking-library/merch-promoting?id=" + String(shortId);

export function detailUrlsFile(root, date, account) {
  return path.join(stateDir(root, date, account), "detail-urls.json");
}

// 账号级素材根目录：未显式给 material_root 时，落到 <素材根>/<account>/，账号之间素材不混放
export function accountMaterialRoot(task) {
  if (task.material_root) return task.material_root;
  return path.join("D:/素材", String(task.account));
}

// 打开浏览器工作区（支持按账号绑定独立 profile，实现浏览器层隔离）
export async function openSpace(task, spaceName) {
  const fn = globalThis.taskSpace;
  if (!fn) return null;
  const name = spaceName + " " + String(task.account);
  const create = async () => (task.profile_id ? await fn(name, { profileId: task.profile_id }) : await fn(name));

  let space;
  try {
    space = await create();
  } catch (e) {
    if (!/already exists/i.test(String(e.message || e))) throw e;
    // 同名空间残留（上一轮中断留下）：先尝试关掉，名字仍被占用就退回带时间戳的新空间。
    // 必须新建空间，profileId 才会生效——复用旧空间会破坏账号隔离。
    try {
      const all = await listTaskSpaces();
      const hit = all.find((s) => s.name === name);
      if (hit && hit.ownership !== "user") {
        const old = await fn(hit.id);
        await old.finish({ keep: [] });
      }
    } catch (e2) {}
    const altName = name + " " + Date.now();
    space = task.profile_id ? await fn(altName, { profileId: task.profile_id }) : await fn(altName);
  }

  const pages = await space.pages();
  for (let i = pages.length - 1; i >= 1; i--) { try { await pages[i].close(); } catch (e) {} }
  return { space, page: (await space.pages())[0] };
}

export function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (e) { return fallback; }
}

export function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2), "utf8");
}

export function fileHash(file) {
  try { return crypto.createHash("sha1").update(fs.readFileSync(file)).digest("hex").slice(0, 12); }
  catch (e) { return null; }
}

// 复核：执行前记录输入与参数
export function preReview(state, node, inputSummary) {
  const rec = {
    node,
    phase: "pre",
    at: new Date().toISOString(),
    input: inputSummary || {},
    inputHash: inputSummary ? crypto.createHash("sha1").update(JSON.stringify(inputSummary)).digest("hex").slice(0, 12) : null,
  };
  state.reviews.push(rec);
  writeJson(path.join(state.dir, "review.json"), state.reviews);
  return rec;
}

// 复核：执行后核对结果并输出异常摘要
export function postReview(state, node, outputSummary, expected, issues) {
  const rec = {
    node,
    phase: "post",
    at: new Date().toISOString(),
    output: outputSummary || {},
    outputHash: outputSummary ? crypto.createHash("sha1").update(JSON.stringify(outputSummary)).digest("hex").slice(0, 12) : null,
    expected: expected || null,
    mismatch: expected !== undefined && outputSummary?.count !== expected,
    issues: issues || [],
  };
  state.reviews.push(rec);
  writeJson(path.join(state.dir, "review.json"), state.reviews);
  return rec;
}

export function loadState(root, date, account) {
  const dir = stateDir(root, date, account);
  const runFile = path.join(dir, "run.json");
  let run = readJson(runFile);
  if (!run || run.run_id !== runId(date, account)) {
    run = { run_id: runId(date, account), date, account, created_at: new Date().toISOString(), nodes: {}, params: {} };
    writeJson(runFile, run);
  }
  const reviews = readJson(path.join(dir, "review.json"), []);
  return { dir, run, reviews };
}

export function markNode(state, node, status, extra) {
  state.run.nodes[node] = { status, at: new Date().toISOString(), ...(extra || {}) };
  state.run.updated_at = new Date().toISOString();
  writeJson(path.join(state.dir, "run.json"), state.run);
}

export function nodeStatus(state, node) {
  return state.run.nodes[node]?.status || "pending";
}

export function shouldSkip(state, node, skipList) {
  return skipList.includes(node) || nodeStatus(state, node) === "done" || nodeStatus(state, node) === "skipped";
}

export function skipNode(state, node, reason) {
  markNode(state, node, "skipped", { reason });
  postReview(state, node, { count: 0 }, undefined, [{ node, code: "SKIPPED", detail: reason }]);
}

// ---- 浏览器操作（在 ego-browser nodejs 环境内使用）----

export async function scrollAndClick(page, locatorFn) {
  const g = await page.evaluate((fnSrc) => {
    const fn = new Function("return (" + fnSrc + ")")();
    const els = fn([...document.querySelectorAll("*")]);
    const e = els[els.length - 1];
    if (!e) return null;
    e.scrollIntoView({ block: "center" });
    const b = e.getBoundingClientRect();
    return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) };
  }, locatorFn.toString());
  if (!g) return false;
  await page.waitForTimeout(500);
  const g2 = await page.evaluate((fnSrc) => {
    const fn = new Function("return (" + fnSrc + ")")();
    const els = fn([...document.querySelectorAll("*")]);
    const e = els[els.length - 1];
    const b = e.getBoundingClientRect();
    return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2), top: Math.round(b.top) };
  }, locatorFn.toString());
  if (g2.top < 0 || g2.top > 900) return false;
  await page.mouse.click(g2.x, g2.y);
  return true;
}

export async function typeInto(page, inputIndex, value) {
  const g = await page.evaluate((idx) => {
    const el = [...document.querySelectorAll("input")].filter((e) => e.getBoundingClientRect().width > 0)[idx];
    if (!el) return null;
    el.scrollIntoView({ block: "center" });
    const b = el.getBoundingClientRect();
    return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) };
  }, inputIndex);
  if (!g) return false;
  await page.waitForTimeout(600);
  await page.mouse.click(g.x, g.y);
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.type(String(value));
  await page.waitForTimeout(500);
  return true;
}

// 多轮补空：适合 React 隔行点空问题
export async function fillAllByPredicate(page, predicateFn, values) {
  for (let pass = 0; pass < 5; pass++) {
    const empties = await page.evaluate((fnSrc) => {
      const fn = new Function("return (" + fnSrc + ")")();
      const els = fn([...document.querySelectorAll("input")]);
      return els.map((e, i) => (e.value ? -1 : i)).filter((i) => i >= 0);
    }, predicateFn.toString());
    if (!empties.length) break;
    for (const i of empties) {
      await page.evaluate((fnSrc, idx) => {
        const fn = new Function("return (" + fnSrc + ")")();
        const e = fn([...document.querySelectorAll("input")])[idx];
        if (e) e.scrollIntoView({ block: "center" });
      }, predicateFn.toString(), i);
      await page.waitForTimeout(700);
      const g = await page.evaluate((fnSrc, idx) => {
        const fn = new Function("return (" + fnSrc + ")")();
        const e = fn([...document.querySelectorAll("input")])[idx];
        const b = e.getBoundingClientRect();
        return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) };
      }, predicateFn.toString(), i);
      await page.mouse.click(g.x, g.y);
      await page.waitForTimeout(250);
      await page.keyboard.type(String(values[i] || ""));
      await page.waitForTimeout(600);
    }
  }
}

export async function uploadFiles(page, paths, clickLocatorFn) {
  const chooserPromise = page.waitForFileChooser({ timeout: 20000 });
  await scrollAndClick(page, clickLocatorFn);
  const chooser = await chooserPromise;
  await chooser.setFiles(paths.map((p) => path.resolve(p)));
  // 等待上传完成
  for (let i = 0; i < 40; i++) {
    await page.waitForTimeout(5000);
    const busy = await page.evaluate(() => (document.body.innerText || "").match(/取消上传/g)?.length || 0);
    if (busy === 0) return true;
  }
  return false;
}

// 解析销售额文案："5千+" -> 5000, "1.5万+" -> 15000
export function parseAmount(s) {
  if (!s) return 0;
  const t = String(s).replace(/[+＋]/g, "").trim();
  const m = t.match(/([\d.]+)\s*(万|w|W|千|k|K)?/);
  if (!m) return 0;
  let v = parseFloat(m[1]);
  const u = m[2];
  if (u === "万" || u === "w" || u === "W") v *= 10000;
  else if (u === "千" || u === "k" || u === "K") v *= 1000;
  return v;
}

export function safeName(s) {
  return String(s || "").replace(/[\\/:*?"<>|\r\n\t]/g, "_").replace(/\s+/g, " ").trim();
}

export function titleSafe(s, max = 55) {
  let t = safeName(s).replace(/\.mp4$/i, "");
  if (t.length > max) t = t.slice(0, max);
  return t;
}

export function dedupeByHash(items) {
  const seen = new Set();
  const out = [];
  for (const it of items) {
    const h = it.hash || fileHash(it.path);
    if (h && seen.has(h)) continue;
    if (h) seen.add(h);
    out.push({ ...it, hash: h });
  }
  return out;
}

// 终态摘要：只输出异常与计数，控制 token
export function finalDigest(state, node) {
  const issues = state.reviews.filter((r) => r.phase === "post" && r.issues?.length).flatMap((r) => r.issues);
  return {
    node,
    run_id: state.run.run_id,
    status: nodeStatus(state, node),
    issue_count: issues.length,
    issues: issues.slice(0, 20),
  };
}
