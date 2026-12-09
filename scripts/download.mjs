// N2 素材下载：按销售额降序取前 N 视频，不足顺延，内容去重，只下视频不下截图
// 分两步：step=capture（ego 浏览器内 hook 抓直链）；step=fetch（node 下载落盘）

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  loadState, markNode, shouldSkip, skipNode, preReview, postReview,
  writeJson, readJson, listParam, parseAmount, safeName, dedupeByHash, finalDigest,
} from "./common.mjs";

const SKILL_ROOT = "C:/Users/kevin/.workbuddy/skills/douyin-auto-launch";
const taskFile = process.env.DA_TASK || "C:/Users/kevin/.workbuddy/skills/douyin-auto-launch/state/_current.json";
const task = JSON.parse(fs.readFileSync(taskFile, "utf8"));
const { date, account, skill_root = SKILL_ROOT, step = "all" } = task;
const topN = task.video_top_n || 10;
const rankBy = task.rank_by || "sales_amount"; // sales_amount | sales | play_count
const skipList = listParam(task, "skip_nodes");
const dryRun = !!task.dry_run;

const state = loadState(skill_root, date, account);
if (shouldSkip(state, "N2", skipList)) {
  skipNode(state, "N2", "skip_nodes 或已完成");
  console.log(JSON.stringify(finalDigest(state, "N2")));
  process.exit(0);
}
if (dryRun) {
  skipNode(state, "N2", "dry_run");
  console.log(JSON.stringify(finalDigest(state, "N2")));
  process.exit(0);
}

const selected = readJson(path.join(state.dir, "selected.json"));
if (!selected?.picked?.length) {
  const issue = { node: "N2", code: "NO_SELECTION", detail: "缺少 N1 选品结果" };
  markNode(state, "N2", "failed", { reason: issue.detail });
  postReview(state, "N2", { count: 0 }, null, [issue]);
  console.log(JSON.stringify(finalDigest(state, "N2")));
  process.exit(1);
}

// ---------- step capture：在 ego 浏览器里 hook pack_detail ----------
if (step === "all" || step === "capture") {
  preReview(state, "N2", { step: "capture", products: selected.picked.length, topN, rankBy });

  if (!globalThis.taskSpace) {
    console.log("CAPTURE_REQUIRES_EGO");
    process.exit(2);
  }

  const btask = await globalThis.taskSpace("auto-launch capture " + account);
  let ps = await btask.pages();
  for (let i = ps.length - 1; i >= 1; i--) { try { await ps[i].close(); } catch (e) {} }
  const page = ps[0];

  const outDir = path.join(state.dir, "materials");
  fs.mkdirSync(outDir, { recursive: true });
  const issues = [];

  for (const prod of selected.picked) {
    const pid = String(prod.product_id);
    const existing = readJson(path.join(outDir, pid + ".json"));
    if (existing?.items?.length >= topN) continue; // 断点续跑

    await page.goto("https://buyin.jinritemai.com/dashboard/merch-picking-library/merch-promoting?id=" + pid);
    await page.waitForTimeout(8000);

    // 装 hook（导航后）
    await page.evaluate(() => {
      if (window.__capHooked) { window.__cap = []; return; }
      window.__capHooked = true;
      window.__cap = [];
      const KEY = /pack_detail/i;
      const oo = XMLHttpRequest.prototype.open, os = XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.open = function (m, u) { this.__u = u; return oo.apply(this, arguments); };
      XMLHttpRequest.prototype.send = function () {
        this.addEventListener("load", function () { try { if (KEY.test(this.__u || "")) window.__cap.push(this.responseText); } catch (e) {} });
        return os.apply(this, arguments);
      };
      const of = window.fetch;
      window.fetch = function (...a) {
        const u = typeof a[0] === "string" ? a[0] : (a[0] && a[0].url) || "";
        return of.apply(this, a).then((r) => {
          try { if (KEY.test(u)) { const c = r.clone(); c.text().then((t) => window.__cap.push(t)).catch(() => {}); } } catch (e) {}
          return r;
        });
      };
    });

    // 切「带货数据」再切「带货内容」触发请求
    const clickByText = (txt) => page.evaluate((t) => {
      const els = [...document.querySelectorAll("div,span,li,button")].filter((e) => (e.innerText || "").trim() === t && e.getBoundingClientRect().width > 20 && e.getBoundingClientRect().width < 200 && e.getBoundingClientRect().height > 10);
      const inner = els.filter((e) => ![...e.children].some((c) => (c.innerText || "").trim() === t));
      const e = inner[0] || els[0];
      if (!e) return null;
      const b = e.getBoundingClientRect();
      return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) };
    }, txt);

    const t1 = await clickByText("带货数据"); if (t1) { await page.mouse.click(t1.x, t1.y); await page.waitForTimeout(3000); }
    const t2 = await clickByText("带货内容"); if (t2) { await page.mouse.click(t2.x, t2.y); await page.waitForTimeout(5000); }

    // 翻页抓全
    const meta = await page.evaluate(() => {
      const m = (document.body.innerText || "").match(/共\s*(\d+)\s*个视频/);
      const pages = [...document.querySelectorAll("li.aurora-pagination-item")].map((e) => parseInt((e.innerText || "").trim(), 10)).filter((n) => !isNaN(n));
      return { total: m ? +m[1] : 0, maxPage: pages.length ? Math.max(...pages) : 1 };
    });
    for (let p = 2; p <= Math.min(meta.maxPage, 12); p++) {
      const g = await page.evaluate((n) => {
        const items = [...document.querySelectorAll("li.aurora-pagination-item")].filter((e) => (e.innerText || "").trim() === String(n));
        if (!items.length) return null;
        items[0].scrollIntoView({ block: "center" });
        const b = items[0].getBoundingClientRect();
        return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) };
      }, p);
      if (!g) break;
      await page.mouse.click(g.x, g.y);
      await page.waitForTimeout(3200);
    }

    // 解析所有作品
    const items = await page.evaluate(() => {
      const seen = new Map();
      for (const body of (window.__cap || [])) {
        let j; try { j = JSON.parse(body); } catch (e) { continue; }
        const arr = j?.data?.model?.sale_content_data?.content_list;
        if (!arr) continue;
        for (const x of arr) {
          const id = String(x.content_id || "");
          if (!id || seen.has(id)) continue;
          let url = "";
          const mi = x.media_info || {};
          const u = mi.video_url || mi.play_url || "";
          if (typeof u === "string") url = u;
          else if (Array.isArray(u) && u.length) url = u[0].url || u[0].play_url || "";
          if (!url) {
            (function find(o, d) {
              if (url || !o || d > 6) return;
              if (typeof o === "string") { if (/^https?:\/\//.test(o) && /(\.mp4|douyinvod|bytevcloud|\/video\/tos\/)/.test(o)) url = o; return; }
              if (Array.isArray(o)) { for (const y of o) find(y, d + 1); return; }
              if (typeof o === "object") { for (const k in o) find(o[k], d + 1); }
            })(x.media_info || x, 0);
          }
          seen.set(id, {
            content_id: id, url,
            sales_amount: x.format_sales_amount || "",
            sales_amount_num: 0,
            sales: x.format_sales || "",
            sales_num: 0,
            play_count: x.play_count || 0,
            title: String(x.content_title || "").slice(0, 60),
            author: x.author_name || "",
          });
        }
      }
      return [...seen.values()];
    });

    // 排序：销售额降序（主），销量降序（次），播放降序（末）
    const sorted = items
      .map((x) => ({ ...x, sales_amount_num: parseAmount(x.sales_amount), sales_num: parseAmount(x.sales) }))
      .filter((x) => x.url)
      .sort((a, b) => (rankBy === "sales" ? b.sales_num - a.sales_num : b.sales_amount_num - a.sales_amount_num) || b.sales_num - a.sales_num || b.play_count - a.play_count);

    if (sorted.length < topN) {
      issues.push({ node: "N2", product_id: pid, code: "INSUFFICIENT_SOURCE", detail: `页面仅 ${sorted.length} 个视频，不足 ${topN}` });
    }

    // 顺延取：前 topN 个有效（去重在 fetch 阶段按 hash）
    const chosen = sorted.slice(0, Math.max(topN, sorted.length));
    writeJson(path.join(outDir, pid + ".json"), {
      product_id: pid,
      product_name: prod.product_name || prod.raw || "",
      rank_by: rankBy,
      total_found: sorted.length,
      chosen_count: chosen.length,
      items: chosen.map((x, i) => ({ ...x, rank: i + 1 })),
      captured_at: new Date().toISOString(),
    });
    console.log("captured " + pid + " -> " + chosen.length + "/" + sorted.length);
  }

  postReview(state, "N2", { step: "capture", count: selected.picked.length }, selected.picked.length, issues);
  if (step === "capture") {
    markNode(state, "N2", "captured", { issues: issues.length });
    console.log(JSON.stringify(finalDigest(state, "N2")));
    process.exit(0);
  }
}

// ---------- step fetch：node 直接下载 ----------
if (step === "all" || step === "fetch") {
  const outDir = path.join(state.dir, "materials");
  const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
  const issues = [];
  let total = 0;
  const root = task.material_root || "D:/素材";

  for (const prod of selected.picked) {
    const pid = String(prod.product_id);
    const data = readJson(path.join(outDir, pid + ".json"));
    if (!data?.items?.length) {
      issues.push({ node: "N2", product_id: pid, code: "NO_CAPTURE", detail: "未抓到直链" });
      continue;
    }

    const dir = path.join(root, safeName(data.product_name || prod.product_name || pid));
    fs.mkdirSync(dir, { recursive: true });

    const okItems = [];
    for (const item of data.items) {
      if (okItems.length >= topN) break;
      try {
        const res = await fetch(item.url, { headers: { "user-agent": UA, referer: "https://www.douyin.com/" }, redirect: "follow" });
        if (!res.ok) throw new Error("HTTP " + res.status);
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length < 10240) throw new Error("too small " + buf.length);
        const hash = crypto.createHash("sha1").update(buf).digest("hex");
        if (okItems.some((x) => x.hash === hash)) continue; // 内容重复跳过（标题相同不算）
        const rank = String(okItems.length + 1).padStart(2, "0");
        const fileName = `${rank}_销售额${item.sales_amount || "na"}_${safeName(item.author).slice(0, 12)}_${item.content_id}.mp4`;
        const fp = path.join(dir, fileName);
        fs.writeFileSync(fp, buf);
        okItems.push({ ...item, rank: okItems.length + 1, hash, local_path: fp, bytes: buf.length });
        total++;
      } catch (e) {
        issues.push({ node: "N2", product_id: pid, code: "DOWNLOAD_FAIL", content_id: item.content_id, detail: String(e.message || e).slice(0, 80) });
      }
    }

    writeJson(path.join(outDir, pid + ".result.json"), {
      product_id: pid, product_name: data.product_name,
      downloaded: okItems.length, target: topN, items: okItems,
      finished_at: new Date().toISOString(),
    });
    writeJson(path.join(dir, ".dld-product.json"), { productId: pid, productName: data.product_name, updatedAt: new Date().toISOString() });
  }

  markNode(state, "N2", "done", { downloaded: total });
  postReview(state, "N2", { count: total }, selected.picked.length * topN, issues);
  console.log(JSON.stringify(finalDigest(state, "N2")));
}
