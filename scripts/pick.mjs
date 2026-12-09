// N1 选品节点：读取外部选品规则，选出 target_count 个商品，剔除已发布
// 运行：ego-browser nodejs -e "await import('file:///.../scripts/pick.mjs')"
// 参数写在 state/<run_id>/params.json 里（由编排器 N0 写入）

import fs from "node:fs";
import path from "node:path";
import {
  loadState, markNode, nodeStatus, shouldSkip, skipNode,
  preReview, postReview, writeJson, readJson, listParam, finalDigest,
} from "./common.mjs";

const SKILL_ROOT = "C:/Users/kevin/.workbuddy/skills/douyin-auto-launch";

// 从状态目录读 N0 写入的参数
const taskFile = process.env.DA_TASK || "C:/Users/kevin/.workbuddy/skills/douyin-auto-launch/state/_current.json";
const task = JSON.parse(fs.readFileSync(taskFile, "utf8"));
const { date, account, skill_root = SKILL_ROOT } = task;
const target = task.target_count || 10;
const skipList = listParam(task, "skip_nodes");
const ruleRef = task.selection_rule_ref;
const dryRun = !!task.dry_run;

const state = loadState(skill_root, date, account);
state.run.params = { ...state.run.params, ...task };
writeJson(path.join(state.dir, "run.json"), state.run);

if (shouldSkip(state, "N1", skipList)) {
  skipNode(state, "N1", "skip_nodes 或已完成");
  console.log(JSON.stringify(finalDigest(state, "N1")));
  process.exit(0);
}

if (dryRun) {
  skipNode(state, "N1", "dry_run");
  console.log(JSON.stringify(finalDigest(state, "N1")));
  process.exit(0);
}

if (!ruleRef) {
  const issue = { node: "N1", code: "MISSING_RULE", detail: "缺少 selection_rule_ref，选品规则必须由外部提供" };
  markNode(state, "N1", "failed", { reason: issue.detail });
  postReview(state, "N1", { count: 0 }, target, [issue]);
  console.log(JSON.stringify(finalDigest(state, "N1")));
  process.exit(1);
}

preReview(state, "N1", { target, ruleRef, account, date });

const taskSpaceFn = globalThis.taskSpace;
if (!taskSpaceFn) {
  const issue = { node: "N1", code: "NO_BROWSER", detail: "必须在 ego-browser nodejs 环境运行" };
  markNode(state, "N1", "failed", { reason: issue.detail });
  postReview(state, "N1", { count: 0 }, target, [issue]);
  console.log(JSON.stringify(finalDigest(state, "N1")));
  process.exit(1);
}

const btask = await taskSpaceFn("auto-launch pick " + account);
let ps = await btask.pages();
for (let i = ps.length - 1; i >= 1; i--) { try { await ps[i].close(); } catch (e) {} }
const page = ps[0];

// 读取外部规则文件（JSON），只作为筛选条件，不含选品逻辑硬编码
let rule = {};
try {
  const content = fs.readFileSync(ruleRef, "utf8");
  rule = ruleRef.endsWith(".json") ? JSON.parse(content) : {};
} catch (e) {
  // ruleRef 也可能是文本描述，交给调用方在 prompt 里解释，这里仅记录
  rule = { raw_ref: ruleRef, note: "非 JSON 规则文件，由调用方在提示词中解释" };
}

// 打开选品广场
await page.goto("https://buyin.jinritemai.com/dashboard/merch-picking-library");
await page.waitForTimeout(9000);

// 已发布商品清单（从千川本地状态里读 plan_id 非空的商品）
const launchedFile = path.join(skill_root, "state", "_launched_products.json");
const launched = new Set((readJson(launchedFile, []) || []).map((x) => String(x.product_id || x)));

// 抓商品列表（页面可见文本）
const scraped = await page.evaluate(() => {
  const out = [];
  const cards = [...document.querySelectorAll("div")].filter((e) => {
    const t = (e.innerText || "");
    return /ID\s*[:：]\s*\d{10,}/.test(t) && /佣金|预计赚/.test(t) && e.getBoundingClientRect().width > 250;
  });
  for (const c of cards) {
    const t = (c.innerText || "").replace(/\s+/g, " ");
    const id = (t.match(/ID\s*[:：]\s*(\d{10,})/) || [])[1];
    const rate = (t.match(/(\d+)\s*%\s*预计赚/) || [])[1];
    const earn = (t.match(/预计赚\s*￥\s*([\d.]+)/) || [])[1];
    const sales = (t.match(/(\d+(?:\.\d+)?万?)\s*月销/) || [])[1];
    if (id && !out.some((x) => x.product_id === id)) {
      out.push({ product_id: id, raw: t.slice(0, 160), commission_rate: rate ? +rate : null, per_order_commission: earn ? +earn : null, sales_text: sales || null });
    }
  }
  return out;
});

// 规则过滤：使用外部 rule 的字段（若提供），否则保留全部交给调用方判断
const rules = rule.filters || [];
function matchRules(item) {
  for (const r of rules) {
    const field = r.field;
    const val = item[field];
    if (val === null || val === undefined) return false;
    if (r.min !== undefined && !(val >= r.min)) return false;
    if (r.max !== undefined && !(val <= r.max)) return false;
    if (r.equals !== undefined && val !== r.equals) return false;
  }
  return true;
}

const candidates = scraped.filter((x) => !launched.has(String(x.product_id)) && matchRules(x));
const picked = candidates.slice(0, target);
const issues = [];

if (picked.length < target) {
  issues.push({ node: "N1", code: "SHORTFALL", detail: `命中 ${picked.length}/${target}，已按实际数量继续` });
}

// 加入选品车 + 橱窗（由外部规则决定是否执行）
if (rule.add_to_cart !== false && picked.length) {
  for (const p of picked) {
    try {
      const clicked = await page.evaluate((id) => {
        const els = [...document.querySelectorAll("div,li,tr")].filter((e) => (e.innerText || "").includes("ID：" + id) && e.getBoundingClientRect().height > 40 && e.getBoundingClientRect().height < 180);
        const e = els[els.length - 1];
        if (!e) return false;
        e.scrollIntoView({ block: "center" });
        e.click();
        return true;
      }, p.product_id);
      p.cart_clicked = !!clicked;
    } catch (e) { p.cart_clicked = false; issues.push({ node: "N1", code: "CART_FAIL", product_id: p.product_id, detail: String(e.message || e).slice(0, 80) }); }
  }
}

const outFile = path.join(state.dir, "selected.json");
writeJson(outFile, { date, account, target, rule_ref: ruleRef, picked, generated_at: new Date().toISOString() });

markNode(state, "N1", "done", { count: picked.length, out_file: outFile });
postReview(state, "N1", { count: picked.length, out_file: outFile }, target, issues);
console.log(JSON.stringify(finalDigest(state, "N1")));
