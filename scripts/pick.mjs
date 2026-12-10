// N1 选品节点：读取外部选品规则，选出 target_count 个商品，剔除已发布
// 运行：ego-browser nodejs -e "await import('file:///.../scripts/pick.mjs')"
// 参数写在 state/_current.json 里（也可用 DA_TASK 指定）
//
// 关键：选品广场必须切到【列表视图】再抓。缩略图卡片上没有好评率、带货达人数，
// 销量也只是「4.75万」这种文案；列表视图这四列都是现成的数字，直接读。

import fs from "node:fs";
import path from "node:path";
import {
  SKILL_ROOT, DEFAULT_TASK_FILE,
  loadState, markNode, nodeStatus, shouldSkip, skipNode,
  preReview, postReview, writeJson, readJson, listParam, finalDigest,
  launchedListFile, openSpace,
} from "./common.mjs";

// 从状态目录读 N0 写入的参数（路径自动取脚本所在目录）
const taskFile = process.env.DA_TASK || DEFAULT_TASK_FILE;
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

if (!globalThis.taskSpace) {
  const issue = { node: "N1", code: "NO_BROWSER", detail: "必须在 ego-browser nodejs 环境运行" };
  markNode(state, "N1", "failed", { reason: issue.detail });
  postReview(state, "N1", { count: 0 }, target, [issue]);
  console.log(JSON.stringify(finalDigest(state, "N1")));
  process.exit(1);
}

// 读取外部规则文件（JSON），只作为筛选条件，不含选品逻辑硬编码
let rule = {};
try {
  const content = fs.readFileSync(ruleRef, "utf8");
  rule = ruleRef.endsWith(".json") ? JSON.parse(content) : {};
} catch (e) {
  rule = { raw_ref: ruleRef, note: "非 JSON 规则文件，由调用方在提示词中解释" };
}

const opened = await openSpace(task, "auto-launch pick");
const page = opened.page;

// 关掉安全组件弹窗：只点「已完成」，绝不点安装
async function dismissPopup() {
  try {
    const pos = await page.evaluate(() => {
      const els = [...document.querySelectorAll("div,span,button")].filter((e) => (e.innerText || "").trim() === "已完成");
      const e = els.find((x) => x.getBoundingClientRect().width > 0);
      if (!e) return null;
      const b = e.getBoundingClientRect();
      return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) };
    });
    if (pos) {
      await page.mouse.click(pos.x, pos.y);
      await page.waitForTimeout(600);
      return true;
    }
  } catch (e) {}
  return false;
}

// 是否已在列表视图：表头出现「好评率」「带货达人数」且已有数据行
const isListView = () =>
  page.evaluate(() => {
    const t = document.body.innerText || "";
    return /好评率/.test(t) && /带货达人数/.test(t) && document.querySelectorAll("tr").length > 2;
  });

// 切到列表视图：列表区右上角两个图标，九宫格=缩略图 / 三条横线=列表。
// 没有稳定 class，只能按「右侧的、带 svg 的小可点元素」逐个试，点完验证表头出现。
async function ensureListView() {
  if (await isListView()) return true;
  for (let i = 0; i < 4; i++) {
    const pos = await page.evaluate((n) => {
      const vw = window.innerWidth;
      const cands = [...document.querySelectorAll("div,span,button,i,a")].filter((e) => {
        const b = e.getBoundingClientRect();
        if (!b.width || b.width > 46 || b.height > 46) return false;
        if (b.left < vw * 0.78) return false;
        if (!e.querySelector("svg")) return false;
        return true;
      });
      const e = cands[n];
      if (!e) return null;
      e.scrollIntoView({ block: "center", inline: "center" });
      const b = e.getBoundingClientRect();
      return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) };
    }, i);
    if (!pos) break;
    await page.mouse.click(pos.x, pos.y);
    await page.waitForTimeout(1500);
    if (await isListView()) return true;
  }
  return false;
}

// 打开选品广场 → 切列表视图
await page.goto("https://buyin.jinritemai.com/dashboard/merch-picking-library");
await page.waitForTimeout(9000);
await dismissPopup();

const issues = [];
const listViewOk = await ensureListView();
if (!listViewOk) {
  issues.push({
    node: "N1",
    code: "LIST_VIEW_FAIL",
    detail: "未能切到列表视图，好评率/带货达人数/销量可能取不到，已按可见内容降级抓取",
  });
}

// 已发布商品清单（从千川本地状态里读 plan_id 非空的商品）
const launchedFile = launchedListFile(skill_root, account);
const launched = new Set((readJson(launchedFile, []) || []).map((x) => String(x.product_id || x)));

// 抓列表行：先按表头定位列索引，再逐列取值
let scraped = await page.evaluate(() => {
  const toNum = (s) => {
    if (s === null || s === undefined) return null;
    const m = String(s).replace(/,/g, "").match(/([\d.]+)\s*(万|千|w|W|k|K)?/);
    if (!m) return null;
    let v = parseFloat(m[1]);
    const u = m[2] || "";
    if (u === "万" || u === "w" || u === "W") v *= 10000;
    else if (u === "千" || u === "k" || u === "K") v *= 1000;
    return Math.round(v);
  };

  // 价格要保留小数：¥9.9 不能变成 10，否则价格上限判断会失真
  const toPrice = (s) => {
    if (s === null || s === undefined) return null;
    const m = String(s).replace(/,/g, "").match(/([\d.]+)\s*(万|千|w|W|k|K)?/);
    if (!m) return null;
    let v = parseFloat(m[1]);
    const u = m[2] || "";
    if (u === "万" || u === "w" || u === "W") v *= 10000;
    else if (u === "千" || u === "k" || u === "K") v *= 1000;
    return v;
  };

  const allRows = [...document.querySelectorAll("tr")];

  // 表头：同时含「好评率」「带货达人数」的那一行
  const header = allRows
    .map((tr) => [...tr.querySelectorAll("td,th")].map((e) => (e.innerText || "").replace(/\s+/g, "").trim()))
    .find((arr) => arr.some((h) => h.indexOf("好评率") === 0) && arr.some((h) => h.indexOf("带货达人数") === 0));

  const idx = {};
  if (header) {
    const want = { info: "商品信息", price: "到手价", comm: "佣金", good: "好评率", creator: "带货达人数", sales: "销量", op: "操作" };
    for (const k in want) idx[k] = header.findIndex((h) => h.indexOf(want[k]) === 0);
  }
  const at = (cells, k, fb) => {
    const i = idx[k];
    return i !== undefined && i >= 0 && cells[i] !== undefined ? cells[i] : cells[fb] || "";
  };

  const rows = allRows.filter((tr) => {
    const t = tr.innerText || "";
    return /ID\s*[:：]\s*\d{10,}/.test(t) && /(加选品车|已加选品车)/.test(t);
  });

  const out = [];
  for (const tr of rows) {
    const tds = [...tr.querySelectorAll("td")];
    const cells = (tds.length >= 5 ? tds : [tr]).map((d) => (d.innerText || "").replace(/\s+/g, " ").trim());

    const info = at(cells, "info", 0);
    const idm = info.match(/ID\s*[:：]\s*(\d{12,})/) || info.match(/\b(\d{15,})\b/);
    if (!idm) continue;
    const id = idm[1];
    if (out.some((x) => x.product_id === id)) continue;

    // 商品名：第一列里最长的、且不是 ID / 标签 / 按钮 的文本块
    let name = "";
    if (tds[0]) {
      const skip = /^(加选品车|已加选品车|超值购入|流量扶持|现货|包邮|运费险|消费券|秒杀|新品)$/;
      const cands = [...tds[0].querySelectorAll("div,span,a,p")]
        .map((e) => (e.innerText || "").replace(/\s+/g, " ").trim())
        .filter((t) => t.length > 4 && !/ID\s*[:：]/.test(t) && !skip.test(t));
      name = cands.sort((a, b) => b.length - a.length)[0] || "";
    }
    if (!name) name = info.replace(/ID\s*[:：]\s*\d+/, "").trim().slice(0, 80);

    const priceCell = at(cells, "price", 1);
    const commCell = at(cells, "comm", 2);
    const goodCell = at(cells, "good", 3);
    const creatorCell = at(cells, "creator", 4);
    const salesCell = at(cells, "sales", 5);

    const rate = (commCell.match(/(\d+(?:\.\d+)?)\s*%/) || info.match(/(\d+(?:\.\d+)?)\s*%\s*预计赚/) || [])[1];
    const earn = (commCell.match(/(?:预计赚|赚)\s*[￥¥]\s*([\d.]+)/) || [])[1];
    const good = (goodCell.match(/([\d.]+)\s*%/) || [])[1];

    out.push({
      product_id: id,
      product_name: name,
      price: toPrice(priceCell),
      commission_rate: rate ? parseFloat(rate) : null,
      per_order_commission: earn ? parseFloat(earn) : null,
      good_rate: good ? parseFloat(good) : null,
      creator_count: toNum(creatorCell),
      monthly_sales: toNum(salesCell),
      in_cart: /已加选品车/.test(cells.join(" ")),
      raw: cells.join(" | ").slice(0, 160),
    });
  }
  return out;
});

// 列表视图没切成 → 表格行抓不到，退回按卡片容器抓（字段会少，但有总比没有好）
if (!scraped.length) {
  scraped = await page.evaluate(() => {
    const out = [];
    const boxes = [...document.querySelectorAll("div")].filter((e) => {
      const t = e.innerText || "";
      return /ID\s*[:：]\s*\d{10,}/.test(t) && /(佣金|预计赚)/.test(t) && e.getBoundingClientRect().width > 250;
    });
    for (const c of boxes) {
      const t = (c.innerText || "").replace(/\s+/g, " ");
      const id = (t.match(/ID\s*[:：]\s*(\d{12,})/) || [])[1];
      if (!id || out.some((x) => x.product_id === id)) continue;
      const rate = (t.match(/(\d+(?:\.\d+)?)\s*%\s*预计赚/) || [])[1];
      const earn = (t.match(/预计赚\s*[￥¥]\s*([\d.]+)/) || [])[1];
      const salesTxt = (t.match(/([\d.]+万?)\s*月销/) || [])[1];
      const name = t.replace(/ID\s*[:：]\s*\d+/, "").replace(/[\d.]+%[\s\S]*$/, "").trim().slice(0, 80);
      let sales = null;
      if (salesTxt) {
        const m = salesTxt.match(/([\d.]+)\s*(万)?/);
        if (m) sales = Math.round(parseFloat(m[1]) * (m[2] ? 10000 : 1));
      }
      out.push({
        product_id: id,
        product_name: name,
        price: null,
        commission_rate: rate ? parseFloat(rate) : null,
        per_order_commission: earn ? parseFloat(earn) : null,
        good_rate: null,
        creator_count: null,
        monthly_sales: sales,
        in_cart: /已加选品车/.test(t),
        raw: t.slice(0, 160),
      });
    }
    return out;
  });
  if (scraped.length) {
    issues.push({ node: "N1", code: "DEGRADED_SCRAPE", detail: "按卡片容器降级抓取，仅含佣金/每单佣金/月销" });
  }
}

// 规则过滤：支持数值区间 + 关键词排除
const rules = rule.filters || [];
const exKeywords = [].concat(rule.exclude_keywords || [], rule.exclude_categories || []).filter(Boolean);

function matchRules(item) {
  for (const r of rules) {
    const field = r.field;
    if (!(field in item)) continue; // 脚本不认识的字段不参与判断，下面单独报出
    const val = item[field];
    if (val === null || val === undefined) return false;
    if (r.min !== undefined && !(val >= r.min)) return false;
    if (r.max !== undefined && !(val <= r.max)) return false;
    if (r.equals !== undefined && val !== r.equals) return false;
  }
  for (const kw of exKeywords) {
    if (String(item.product_name || "").includes(kw) || String(item.raw || "").includes(kw)) return false;
  }
  return true;
}

// 规则里写了但脚本不支持的字段，单独报出来，避免"以为生效了"
const supported = new Set(["commission_rate", "per_order_commission", "monthly_sales", "creator_count", "good_rate", "price", "in_cart"]);
for (const r of rules) {
  if (!supported.has(r.field)) {
    issues.push({ node: "N1", code: "RULE_FIELD_UNSUPPORTED", detail: `规则字段 ${r.field} 当前不可用，该条未生效` });
  }
}

const candidates = scraped.filter((x) => !launched.has(String(x.product_id)) && matchRules(x));
const picked = candidates.slice(0, target);

if (picked.length < target) {
  issues.push({ node: "N1", code: "SHORTFALL", detail: `命中 ${picked.length}/${target}，已按实际数量继续` });
}

// 加入选品车：必须真实鼠标点击（DOM click 对 React 按钮无效），点完验证按钮变「已加选品车」
async function clickCart(id) {
  const pos = await page.evaluate((pid) => {
    // 列表视图是 tr；降级到卡片视图时用最内层的 div 容器
    let scope = [...document.querySelectorAll("tr")].find((x) => (x.innerText || "").includes(pid));
    if (!scope) {
      scope = [...document.querySelectorAll("div")]
        .filter((e) => {
          const t = e.innerText || "";
          return t.includes(pid) && t.length < 600;
        })
        .sort((a, b) => (a.innerText || "").length - (b.innerText || "").length)[0];
    }
    if (!scope) return null;
    const btns = [...scope.querySelectorAll("button,div,span,a")].filter((e) => {
      const t = (e.innerText || "").trim();
      return (t === "加选品车" || t === "已加选品车") && e.getBoundingClientRect().width > 0;
    });
    const e = btns.sort((a, b) => (a.innerText || "").length - (b.innerText || "").length)[0];
    if (!e) return null;
    e.scrollIntoView({ block: "center", inline: "center" });
    const b = e.getBoundingClientRect();
    return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2), label: (e.innerText || "").trim() };
  }, id);
  if (!pos) return { ok: false, reason: "button-not-found" };
  if (pos.label === "已加选品车") return { ok: true, reason: "already" };
  if (pos.y < 0 || pos.y > 1000) return { ok: false, reason: "out-of-viewport" };
  await page.mouse.click(pos.x, pos.y);
  await page.waitForTimeout(1500);
  const changed = await page.evaluate((pid) => {
    let scope = [...document.querySelectorAll("tr")].find((x) => (x.innerText || "").includes(pid));
    if (!scope) {
      scope = [...document.querySelectorAll("div")]
        .filter((e) => {
          const t = e.innerText || "";
          return t.includes(pid) && t.length < 600;
        })
        .sort((a, b) => (a.innerText || "").length - (b.innerText || "").length)[0];
    }
    return scope ? /已加选品车/.test(scope.innerText || "") : false;
  }, id);
  return { ok: changed, reason: changed ? "clicked" : "state-not-changed" };
}

if (rule.add_to_cart !== false && picked.length) {
  for (const p of picked) {
    if (p.in_cart) {
      p.cart_clicked = true;
      continue;
    }
    const r = await clickCart(p.product_id);
    p.cart_clicked = r.ok;
    if (!r.ok) issues.push({ node: "N1", code: "CART_FAIL", product_id: p.product_id, detail: r.reason });
  }
}

const outFile = path.join(state.dir, "selected.json");
writeJson(outFile, {
  date,
  account,
  target,
  rule_ref: ruleRef,
  list_view: listViewOk,
  picked,
  generated_at: new Date().toISOString(),
});

markNode(state, "N1", "done", { count: picked.length, out_file: outFile });
postReview(state, "N1", { count: picked.length, out_file: outFile, list_view: listViewOk }, target, issues);
console.log(JSON.stringify(finalDigest(state, "N1")));
