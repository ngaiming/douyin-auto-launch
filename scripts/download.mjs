// N2 素材下载：按销售额降序取前 N 视频，不足顺延，内容去重，只下视频不下截图
// 分两步：step=capture（ego 浏览器内 hook 抓直链）；step=fetch（node 下载落盘）

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  SKILL_ROOT, DEFAULT_TASK_FILE,
  loadState, markNode, shouldSkip, skipNode, preReview, postReview,
  writeJson, readJson, listParam, parseAmount, safeName, dedupeByHash, finalDigest,
  accountMaterialRoot, openSpace, detailUrlOf, detailUrlsFile,
} from "./common.mjs";

const taskFile = process.env.DA_TASK || DEFAULT_TASK_FILE;
const task = JSON.parse(fs.readFileSync(taskFile, "utf8"));
const { date, account, skill_root = SKILL_ROOT, step = "all" } = task;
const topN = task.video_top_n || 10;
// 带货内容列表默认就按本品销量降序，取前 N 直接拿第一页即可
const rankBy = task.rank_by || "sales"; // sales | sales_amount | play_count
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

  const opened = await openSpace(task, "auto-launch capture");
  const { space } = opened;
  let page = opened.page; // 商品详情页指针：每个品会从选品车点开新标签页，然后改指向它

  // 条件等待：轮询直到条件成立，取代固定秒数。返回是否成功。
  const waitUntil = async (fn, timeoutMs = 15000, interval = 300) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      try { if (await fn()) return true; } catch (e) {}
      await page.waitForTimeout(interval);
    }
    return false;
  };

  const outDir = path.join(state.dir, "materials");
  fs.mkdirSync(outDir, { recursive: true });
  const issues = [];

  // ---- shortId 解析 ----
  // 详情页地址是 merch-promoting?id=<shortId>，和 product_id 完全是两套 ID。
  // 用 product_id 拼会打开空页面且不报错，所以这里必须先解析并落盘。
  const urlFile = detailUrlsFile(skill_root, date, account);
  const urlMap = readJson(urlFile, {}) || {};

  const needResolve = selected.picked.filter((p) => !urlMap[String(p.product_id)]?.shortId);
  if (needResolve.length) {
    // 从选品车列表页点商品标题打开详情页，读地址栏里的 shortId
    await page.goto("https://buyin.jinritemai.com/dashboard/merch-picking-cart", { timeout: 70000 });
    await page.waitForTimeout(9000);

    for (const p of needResolve) {
      const pid = String(p.product_id);
      const kw = String(p.product_name || p.raw || "").replace(/\s+/g, "").slice(0, 10);
      const pos = await page.evaluate((k) => {
        const trs = [...document.querySelectorAll("tr")].filter((tr) => /去带货/.test(tr.innerText || ""));
        const tr = trs.find((x) => (x.innerText || "").replace(/\s+/g, "").includes(k));
        if (!tr) return null;
        const el = [...tr.querySelectorAll("div,span,a")].find((e) => (e.innerText || "").trim().length > 12);
        if (!el) return null;
        el.scrollIntoView({ block: "center", inline: "center" });
        const b = el.getBoundingClientRect();
        return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) };
      }, kw);
      if (!pos) {
        issues.push({ node: "N2", product_id: pid, code: "NO_SHORTID", detail: "选品车列表未找到该商品行" });
        continue;
      }
      const before = (await space.pages()).length;
      await page.mouse.click(pos.x, pos.y);
      await page.waitForTimeout(3500);
      const pages = await space.pages();
      const dp = pages.length > before ? pages[pages.length - 1] : page;
      let url = "";
      try { url = String(await dp.url()); } catch (e) {}
      const m = url.match(/merch-promoting\?id=(\d+)/);
      if (m) {
        urlMap[pid] = { shortId: m[1] };
        writeJson(urlFile, urlMap);
      } else {
        issues.push({ node: "N2", product_id: pid, code: "NO_SHORTID", detail: "点击后未拿到 merch-promoting?id= 地址" });
      }
      if (dp !== page) { try { await dp.close(); } catch (e) {} }
      await page.waitForTimeout(800);
    }
    console.log("shortId 解析完成 " + Object.keys(urlMap).length + "/" + selected.picked.length);
  }

  for (const prod of selected.picked) {
    const pid = String(prod.product_id);
    const existing = readJson(path.join(outDir, pid + ".json"));
    if (existing?.items?.length >= topN) continue; // 断点续跑

    const du = urlMap[pid];
    if (!du?.shortId) {
      issues.push({ node: "N2", product_id: pid, code: "NO_SHORTID", detail: "缺少 shortId，已跳过（不能用 product_id 拼详情页 URL）" });
      console.log("SKIP no-shortid " + pid);
      continue;
    }

    // 抓包重试：偶发「进错行/页面没渲染完」会抓到 0 条，自愈重试最多 3 次。
    // 这样不必人工诊断+补跑，偶发失败多花 10-20 秒而非 3 分钟。
    let items = [];
    let pageNo = 1;
    const MAX_ATTEMPT = Number(task.capture_retry) || 3;
    for (let attempt = 1; attempt <= MAX_ATTEMPT; attempt++) {
    // 从选品车点商品标题进入详情页：裸拼 URL 只渲染「带货数据」，
    // 带货内容不发 pack_detail；从选品车进入才会渲染带货内容（实测稳定）。
    await page.goto("https://buyin.jinritemai.com/dashboard/merch-picking-cart", { timeout: 70000, waitUntil: "domcontentloaded" });
    const nameRaw = String(prod.product_name || prod.raw || "").replace(/\s+/g, "");
    // 关键词逐级降级：8 位最精确，万一名称有字符差异可用 5/3 位兜底
    const keys = [nameRaw.slice(0, 8), nameRaw.slice(0, 5), nameRaw.slice(0, 3)].filter((x) => x.length >= 3);
    // 关键：必须等「目标商品行」出现，而不是「有任意行」——
    // 只等 tr.length>1 会在行内容还没渲染时点到别的商品，抓到空数据。
    await waitUntil(() => page.evaluate((ks) => {
      const txt = [...document.querySelectorAll("tr")].map((x) => (x.innerText || "").replace(/\s+/g, "")).join("|");
      return ks.some((k) => txt.includes(k));
    }, keys), 25000);
    let cartPos = null;
    let kwUsed = keys[0];
    for (const k of keys) {
      cartPos = await page.evaluate((kk) => {
        const tr = [...document.querySelectorAll("tr")].find((x) => (x.innerText || "").replace(/\s+/g, "").includes(kk));
        if (!tr) return null;
        const el = [...tr.querySelectorAll("div,span,a")].find((e) => (e.innerText || "").trim().length > 12);
        if (!el) return null;
        el.scrollIntoView({ block: "center" });
        const b = el.getBoundingClientRect();
        return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) };
      }, k);
      if (cartPos) { kwUsed = k; break; }
    }
    if (!cartPos) {
      issues.push({ node: "N2", product_id: pid, code: "NO_CART_ROW", detail: "选品车未找到商品行：" + keys.join("/") });
      continue;
    }
    const beforeTabs = (await space.pages()).length;
    await page.mouse.click(cartPos.x, cartPos.y);
    // 等新标签页真的打开且地址栏带上 detail id（原来死等 6 秒）
    let tabs = await space.pages();
    const tNew = Date.now();
    while (tabs.length <= beforeTabs && Date.now() - tNew < 12000) {
      await page.waitForTimeout(300);
      tabs = await space.pages();
    }
    if (tabs.length > beforeTabs) {
      if (page !== opened.page) { try { await page.close(); } catch (e) {} }
      page = tabs[tabs.length - 1]; // 切到新开的详情页
      // 等详情页带货内容 tab 渲染（原来紧接着还死等一段时间）
      await waitUntil(() => page.evaluate(() => /带货内容/.test(document.body.innerText || "")), 15000);
    }
    // 关掉之前遗留的详情标签，只留选品车 + 当前详情，避免标签越来越多
    const allTabs = await space.pages();
    for (let i = 1; i < allTabs.length - 1; i++) { try { await allTabs[i].close(); } catch (e) {} }

    // 装 hook（在详情页上），__capHooked 跨 reload 保留
    await page.evaluate((token) => {
      // 每个标签页强制重装：__capHooked 用 token 区分，避免跨标签页残留导致新页没装 hook
      if (window.__capHooked === token) { window.__cap = []; return; }
      window.__capHooked = token;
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
    }, String(pid) + "_" + Date.now());

    // 不 reload：从选品车点进的新页，点 tab 会重新发 pack_detail（已验证）。
    // reload 反而会让页面回到「带货数据」默认视图，抓不到带货内容。

    // 切「带货数据」再切「带货内容」触发请求
    const clickByText = (txt) => page.evaluate((t) => {
      const els = [...document.querySelectorAll("div,span,li,button")].filter((e) => (e.innerText || "").trim() === t && e.getBoundingClientRect().width > 20 && e.getBoundingClientRect().width < 200 && e.getBoundingClientRect().height > 10);
      const inner = els.filter((e) => ![...e.children].some((c) => (c.innerText || "").trim() === t));
      const e = inner[0] || els[0];
      if (!e) return null;
      const b = e.getBoundingClientRect();
      return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) };
    }, txt);

    const t1 = await clickByText("带货数据"); if (t1) { await page.mouse.click(t1.x, t1.y); await page.waitForTimeout(600); }
    const t2 = await clickByText("带货内容");
    if (t2) {
      await page.mouse.click(t2.x, t2.y);
      // 等到 pack_detail 响应落进 __cap（原来死等 5 秒，通常 1-2 秒就到）
      await waitUntil(() => page.evaluate(() => (window.__cap || []).length > 0), 12000);
    }

    // 默认排序就是销量优先，第一页即最高销量：第一页够 topN 就不翻页
    const meta = await page.evaluate(() => {
      const m = (document.body.innerText || "").match(/共\s*(\d+)\s*个视频/);
      const pages = [...document.querySelectorAll("li.aurora-pagination-item")].map((e) => parseInt((e.innerText || "").trim(), 10)).filter((n) => !isNaN(n));
      return { total: m ? +m[1] : 0, maxPage: pages.length ? Math.max(...pages) : 1 };
    });

    // 解析已经拦到的所有作品（page 主世界累积）
    const parseItems = () => page.evaluate(() => {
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

    // 默认排序即销量最高。判断"够不够"时留出去重/失败的缓冲：
    // 候选里常有内容重复的（hash 去重）和超时失败的，只按 topN 判断会最后凑不满。
    items = await parseItems();
    pageNo = 1;
    const needCandidates = topN + 4; // 缓冲 4 条，覆盖去重与超时损耗
    const maxPage = Math.min(meta.maxPage || 1, 12);
    while (items.filter((x) => x.url).length < needCandidates && pageNo < maxPage) {
      pageNo++;
      const g = await page.evaluate((n) => {
        const els = [...document.querySelectorAll("li.aurora-pagination-item")].filter((e) => (e.innerText || "").trim() === String(n));
        if (!els.length) return null;
        els[0].scrollIntoView({ block: "center", inline: "center" });
        const b = els[0].getBoundingClientRect();
        return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) };
      }, pageNo);
      if (!g) break;
      await page.mouse.click(g.x, g.y);
      // 等新页响应：__cap 数量增长或页码高亮变化
      const capBefore = await page.evaluate(() => (window.__cap || []).length);
      await waitUntil(() => page.evaluate((n) => (window.__cap || []).length > n, capBefore), 10000);
      items = await parseItems();
    }

    // 一条有效直链都没抓到 = 这次抓包失败，换一次重试（重新进选品车→详情页）
    if (items.some((x) => x.url)) break;
    if (attempt < MAX_ATTEMPT) {
      console.log(`RETRY capture ${pid} attempt ${attempt}/${MAX_ATTEMPT}: 0 items`);
      try { if (page !== opened.page) await page.close(); } catch (e) {}
      page = opened.page;
      await page.waitForTimeout(1200);
    }
    }

    // 排序：按 rank_by 主键降序，其余键依次做次序
    const keyOf = (x) =>
      rankBy === "play_count" ? x.play_count : rankBy === "sales_amount" ? x.sales_amount_num : x.sales_num;
    const sorted = items
      .map((x) => ({ ...x, sales_amount_num: parseAmount(x.sales_amount), sales_num: parseAmount(x.sales) }))
      .filter((x) => x.url)
      .sort((a, b) => keyOf(b) - keyOf(a) || b.sales_num - a.sales_num || b.play_count - a.play_count);

    if (sorted.length < topN) {
      issues.push({ node: "N2", product_id: pid, code: "INSUFFICIENT_SOURCE", detail: `页面仅 ${sorted.length} 个视频，不足 ${topN}` });
    }

    // 顺延取：前 topN 个有效（去重在 fetch 阶段按 hash）
    const chosen = sorted.slice(0, Math.max(topN, sorted.length));
    writeJson(path.join(outDir, pid + ".json"), {
      product_id: pid,
      short_id: du.shortId,
      product_name: prod.product_name || prod.raw || "",
      rank_by: rankBy,
      page_no: pageNo,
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
  const root = accountMaterialRoot(task);

  for (const prod of selected.picked) {
    const pid = String(prod.product_id);
    const data = readJson(path.join(outDir, pid + ".json"));
    if (!data?.items?.length) {
      issues.push({ node: "N2", product_id: pid, code: "NO_CAPTURE", detail: "未抓到直链" });
      continue;
    }

    const dir = path.join(root, safeName(data.product_name || prod.product_name || pid));
    fs.mkdirSync(dir, { recursive: true });

    // 并发下载：抖音直链里有个别文件被 CDN 限速到 120-200KB/s（实测重试无效，同一文件恒定慢），
    // 按批 Promise.all 会被最慢的那一个堵住整批 → 改成 worker 池流水线，一个完成立刻补位。
    // 落盘仍按原始顺位（销量序）编号，保证 01..10 与排名一致，不按完成顺序命名。
    const CONC = Math.max(1, Math.min(16, Number(task.download_concurrency) || 8));
    const timeoutMs = Math.max(15000, Number(task.download_timeout_ms) || 60000);
    const limit = topN + 4; // 多备几条，防个别失败/去重后凑不满
    const slots = data.items.map((item, idx) => ({ item, idx }));
    const got = [];
    const hashes = new Set();
    let cursor = 0;
    let stopTaking = false;
    const okCount = () => got.reduce((n, g) => n + (g.err ? 0 : 1), 0);

    const worker = async () => {
      while (!stopTaking) {
        if (okCount() >= limit) { stopTaking = true; return; }
        if (cursor >= slots.length) return;
        const slot = slots[cursor++];
        try {
          const res = await fetch(slot.item.url, {
            headers: { "user-agent": UA, referer: "https://www.douyin.com/" },
            redirect: "follow",
            // 超过时限还没下完就取消，记为失败往下顺延，不拖住整个流程
            signal: AbortSignal.timeout(timeoutMs),
          });
          if (!res.ok) throw new Error("HTTP " + res.status);
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.length < 10240) throw new Error("too small " + buf.length);
          got.push({ ...slot, buf, hash: crypto.createHash("sha1").update(buf).digest("hex") });
        } catch (e) {
          const msg = String(e.message || e);
          got.push({ ...slot, err: /abort|timeout/i.test(msg) ? `timeout ${Math.round(timeoutMs / 1000)}s` : msg.slice(0, 80) });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONC, slots.length) }, worker));

    got.sort((a, b) => a.idx - b.idx); // 恢复销量顺序后再落盘
    const okItems = [];
    for (const g of got) {
      if (okItems.length >= topN) break;
      if (g.err) {
        issues.push({ node: "N2", product_id: pid, code: "DOWNLOAD_FAIL", content_id: g.item.content_id, detail: g.err });
        continue;
      }
      if (hashes.has(g.hash)) continue; // 内容重复跳过（标题相同不算）
      const rank = String(okItems.length + 1).padStart(2, "0");
      // 文件名前缀跟随实际排序依据，避免「按销量排、却叫销售额」的文不对题
      const tag =
        rankBy === "sales_amount" ? "销售额" + (g.item.sales_amount || "na")
        : rankBy === "play_count" ? "播放" + (g.item.play_count || 0)
        : "销量" + (g.item.sales || "na");
      const fileName = `${rank}_${tag}_${safeName(g.item.author).slice(0, 12)}_${g.item.content_id}.mp4`;
      const fp = path.join(dir, fileName);
      fs.writeFileSync(fp, g.buf);
      hashes.add(g.hash);
      okItems.push({ ...g.item, rank: okItems.length + 1, hash: g.hash, local_path: fp, bytes: g.buf.length });
      total++;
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
