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
  launchedListFile, openSpace, detailUrlsFile,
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
const { space, page } = opened;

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

// 是否已在列表视图：列表视图是真实 table，行是 tr.aurora-table-row
const isListView = () =>
  page.evaluate(() => {
    const t = document.body.innerText || "";
    return /好评率/.test(t) && document.querySelectorAll("tr.aurora-table-row").length > 2;
  });

// 切到列表视图：列表区右上有一个 .index_module__switch-pick-type 容器，
// 里面两个 svg —— 第一个九宫格（卡片视图），最后一个三条横线（列表视图）。
// 等页面出内容（出现「加选品车」即视为列表就绪），取代死等固定秒数
async function waitReady(timeout = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const ok = await page.evaluate(() => /加选品车/.test(document.body.innerText || ""));
    if (ok) return true;
    await page.waitForTimeout(300);
  }
  return false;
}

// 必须点图标本身，点容器没反应。
async function ensureListView() {
  if (await isListView()) return true;
  const pos = await page.evaluate(() => {
    const el = document.querySelector(".index_module__switch-pick-type___fae64");
    if (!el) return null;
    const icons = [...el.querySelectorAll("svg")];
    if (!icons.length) return null;
    const b = icons[icons.length - 1].getBoundingClientRect();
    if (!b.width) return null;
    return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) };
  });
  if (!pos) return false;
  await page.mouse.click(pos.x, pos.y);
  // 等表头真出现（通常 1-2 秒），不再死等 5 秒
  const t0 = Date.now();
  while (Date.now() - t0 < 12000) {
    if (await isListView()) return true;
    await page.waitForTimeout(300);
  }
  return false;
}

// 打开选品广场 → 切列表视图
await page.goto("https://buyin.jinritemai.com/dashboard/merch-picking-library");
await waitReady();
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

  // 列表视图是真实 table：行 = tr.aurora-table-row，商品 ID 挂在 data-row-key 上
  const rows = [...document.querySelectorAll("tr.aurora-table-row")];

  // 表头列名 → 列索引（不硬编码位置，按页面真实表头取）
  const headerCells = [...document.querySelectorAll(".aurora-table-thead tr td, .aurora-table-thead tr th")]
    .map((e) => (e.innerText || "").replace(/\s+/g, "").trim())
    .filter(Boolean);
  const want = { info: "商品信息", price: "到手价", comm: "佣金", good: "好评率", creator: "带货达人数", sales: "销量", op: "操作" };
  const idx = {};
  for (const k in want) {
    const i = headerCells.findIndex((h) => h.indexOf(want[k]) === 0);
    if (i >= 0) idx[k] = i;
  }
  const at = (cells, k, fb) => {
    const i = idx[k];
    return i !== undefined && cells[i] !== undefined ? cells[i] : cells[fb] || "";
  };

  const KNOWN_TAG = /^(高结算率|流量扶持|消费券|运费险|包邮|现货|超值购入|全网高佣|秒杀|新品|直扶持|品牌好货|官方立减)$/;

  const out = [];
  for (const tr of rows) {
    const id = String(tr.getAttribute("data-row-key") || "").trim();
    if (!/^\d{10,}$/.test(id)) continue;
    if (out.some((x) => x.product_id === id)) continue;

    const tds = [...tr.querySelectorAll("td")];
    const cells = tds.map((d) => (d.innerText || "").replace(/\s+/g, " ").trim());

    // 商品名：商品信息列里第一个「不是标签、不是店铺名、不是评分、不是推荐理由」的文本块
    let name = "";
    const infoTd = tds[idx.info !== undefined ? idx.info : 0];
    if (infoTd) {
      const leaves = [...infoTd.querySelectorAll("span,div,a,p")].filter(
        (e) => e.children.length === 0 && (e.innerText || "").trim()
      );
      const hit = leaves.find((e) => {
        const txt = (e.innerText || "").trim();
        const cls = String(e.className || "");
        return !KNOWN_TAG.test(txt) && !/^\d+(\.\d+)?分$/.test(txt) && !cls.includes("score") && !cls.includes("__name___") && !cls.includes("recommend-reason");
      });
      name = hit ? (hit.innerText || "").trim() : "";
    }
    if (!name) name = (at(cells, "info", 0) || "").slice(0, 80);

    // 数值单元格先去掉所有空白再解析（页面会渲染成「¥ 7 .9」「2 .19万」）
    const priceCell = at(cells, "price", 1).replace(/\s+/g, "");
    const commCell = at(cells, "comm", 2).replace(/\s+/g, "");
    const goodCell = at(cells, "good", 3).replace(/\s+/g, "");
    const creatorCell = at(cells, "creator", 4).replace(/\s+/g, "");
    const salesCell = at(cells, "sales", 5).replace(/\s+/g, "");
    const opCell = at(cells, "op", 7).replace(/\s+/g, "");

    const rate = (commCell.match(/(\d+(?:\.\d+)?)%/) || [])[1];
    const earn = (commCell.match(/(?:预计赚|赚)[￥¥]([\d.]+)/) || [])[1];
    const good = (goodCell.match(/([\d.]+)%/) || [])[1];

    out.push({
      product_id: id,
      product_name: name,
      price: toPrice(priceCell),
      commission_rate: rate ? parseFloat(rate) : null,
      per_order_commission: earn ? parseFloat(earn) : null,
      good_rate: good ? parseFloat(good) : null,
      creator_count: toNum(creatorCell),
      monthly_sales: toNum(salesCell),
      in_cart: opCell.includes("已加选品车") || (tr.innerText || "").includes("已加选品车"),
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

// ---- 解析 shortId ----
// 详情页地址是 merch-promoting?id=<commodity_id>，和 product_id 是两套 ID，列表行 DOM 里也拿不到。
// 只能在选品广场这一页、行还在 DOM 里的时候点开标题，从新标签页地址栏取，取完立刻关掉。
const urlFile = detailUrlsFile(skill_root, date, account);
const urlMap = readJson(urlFile, {}) || {};
for (const p of picked) {
  const pid = String(p.product_id);
  if (urlMap[pid]?.shortId) continue;
  const before = (await space.pages()).length;
  const pos = await page.evaluate((id) => {
    const tr = document.querySelector('tr.aurora-table-row[data-row-key="' + id + '"]');
    if (!tr) return null;
    const td0 = tr.querySelectorAll("td")[0];
    if (!td0) return null;
    const el =
      [...td0.querySelectorAll("span,div")].find((e) => e.children.length === 0 && (e.innerText || "").trim().length > 6) || td0;
    let b = el.getBoundingClientRect();
    if (b.top < 0 || b.top > window.innerHeight - 20) {
      el.scrollIntoView({ block: "center" });
      b = el.getBoundingClientRect();
    }
    return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) };
  }, pid);
  if (!pos) {
    issues.push({ node: "N1", code: "NO_SHORTID", product_id: pid, detail: "选中行已不在 DOM，未取到 shortId" });
    continue;
  }
  await page.mouse.click(pos.x, pos.y);
  // 等新标签页出来且地址栏带上 id=（通常 1-2 秒），不再死等 3.5 秒
  const tClick = Date.now();
  let dp = null;
  while (Date.now() - tClick < 10000) {
    const ps = await space.pages();
    if (ps.length > before) {
      dp = ps[ps.length - 1];
      try {
        const uu = String(await dp.url());
        if (/[?&]id=\d+/.test(uu)) break;
      } catch (e) {}
    }
    await page.waitForTimeout(250);
  }
  const pages = await space.pages();
  dp = pages.length > before ? pages[pages.length - 1] : dp;
  let u = "";
  try { if (dp) u = String(await dp.url()); } catch (e) {}
  const mId = u.match(/[?&]id=(\d+)/);
  const mPid = u.match(/[?&]product_id=(\d+)/);
  if (mId && (!mPid || mPid[1] === pid)) {
    urlMap[pid] = { shortId: mId[1], product_name: p.product_name };
    writeJson(urlFile, urlMap);
  } else {
    issues.push({ node: "N1", code: "NO_SHORTID", product_id: pid, detail: u ? "点开后 URL 未匹配到详情 id" : "未打开新页" });
  }
  if (dp) { try { await dp.close(); } catch (e) {} }
  await page.waitForTimeout(600);
}

// 加入选品车：必须真实鼠标点击（DOM click 对 React 按钮无效），点完验证按钮变「已加选品车」
async function clickCart(id) {
  const rowSel = `tr.aurora-table-row[data-row-key="${id}"]`;
  const probe = (pid) =>
    page.evaluate((p) => {
      const tr = document.querySelector('tr.aurora-table-row[data-row-key="' + p + '"]');
      if (!tr) return "no-row";
      if (/已加选品车/.test(tr.innerText || "")) return "already";
      const btns = [...tr.querySelectorAll("button")].filter((e) => (e.innerText || "").includes("加选品车"));
      return btns.length ? "need" : "no-btn";
    }, pid);

  const before = await probe(id);
  if (before === "already") return { ok: true, reason: "already" };
  if (before === "no-row") return { ok: false, reason: "row-not-rendered" };
  if (before === "no-btn") return { ok: false, reason: "button-not-found" };

  // 用选择器点击：ego 会自动把目标滚进视野并在点击前重新解析元素，
  // 比「先量坐标再点」稳——虚拟表格滚动后行会重挂载，旧坐标会点空。
  // 只尝试精确匹配「加选品车」的那一个按钮；不要退化成「行内任意 button」，那会点到标题跳详情页。
  let clicked = false;
  try {
    await page.click(`${rowSel} button:has-text("加选品车")`, { timeout: 8000 });
    clicked = true;
  } catch (e) {}

  // 点完轮询：行变成「已加选品车」或出现成功提示，都算成功；行被卸载也算（虚拟列表刷新）
  for (let i = 0; i < 6; i++) {
    await page.waitForTimeout(1000);
    const st = await probe(id);
    if (st === "already") return { ok: true, reason: "clicked" };
    const toast = await page.evaluate(() =>
      [...document.querySelectorAll("div,span")].some((e) => /加选品车成功|已添加该商品/.test((e.innerText || "").trim()))
    );
    if (toast) return { ok: true, reason: "toast" };
    if (st === "no-row" && clicked) return { ok: true, reason: "row-unmounted" };
  }
  return { ok: false, reason: clicked ? "state-not-changed" : "click-failed" };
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
