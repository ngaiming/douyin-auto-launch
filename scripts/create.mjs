// N3 千川草稿：每品一条，控成本 + ROI 快照 + 预算 + 全部视频 + 等量标题 + 计划名
// N4 发布：发布草稿，互斥确认自动通过，已发布跳过

import fs from "node:fs";
import path from "node:path";
import {
  loadState, markNode, shouldSkip, skipNode, preReview, postReview,
  writeJson, readJson, listParam, titleSafe, finalDigest,
} from "./common.mjs";

const SKILL_ROOT = "C:/Users/kevin/.workbuddy/skills/douyin-auto-launch";
const taskFile = process.env.DA_TASK || "C:/Users/kevin/.workbuddy/skills/douyin-auto-launch/state/_current.json";
const task = JSON.parse(fs.readFileSync(taskFile, "utf8"));
const { date, account, skill_root = SKILL_ROOT, step = "all" } = task;
const budget = task.budget || 1000;
const skipList = listParam(task, "skip_nodes");
const dryRun = !!task.dry_run;
const roiTablePath = path.join(skill_root, "references", "roi-snapshot.md");

const state = loadState(skill_root, date, account);
const selected = readJson(path.join(state.dir, "selected.json"));
if (!selected?.picked?.length) {
  const issue = { node: "N3", code: "NO_SELECTION", detail: "缺少 N1 结果" };
  markNode(state, "N3", "failed", { reason: issue.detail });
  postReview(state, "N3", { count: 0 }, null, [issue]);
  console.log(JSON.stringify(finalDigest(state, "N3")));
  process.exit(1);
}

// 读 ROI 快照：正则从 markdown 表里取「佣金率 → ROI」
function loadRoiTable() {
  const text = fs.readFileSync(roiTablePath, "utf8");
  const map = {};
  const re = /(\d+)%\s*\|\s*([\d.]+)/g;
  let m;
  while ((m = re.exec(text)) !== null) map[+m[1]] = +m[2];
  return map;
}
const roiMap = loadRoiTable();

// ---------- N3 草稿 ----------
if (step === "all" || step === "create") {
  if (shouldSkip(state, "N3", skipList)) {
    skipNode(state, "N3", "skip_nodes 或已完成");
    console.log(JSON.stringify(finalDigest(state, "N3")));
    process.exit(0);
  }
  if (dryRun) {
    skipNode(state, "N3", "dry_run");
    console.log(JSON.stringify(finalDigest(state, "N3")));
    process.exit(0);
  }

  preReview(state, "N3", { products: selected.picked.length, budget, roi_version: "roi-snapshot-v2-20261125" });

  if (!globalThis.taskSpace) {
    const issue = { node: "N3", code: "NO_BROWSER", detail: "必须在 ego-browser nodejs 环境运行" };
    markNode(state, "N3", "failed", { reason: issue.detail });
    postReview(state, "N3", { count: 0 }, selected.picked.length, [issue]);
    console.log(JSON.stringify(finalDigest(state, "N3")));
    process.exit(1);
  }

  const btask = await globalThis.taskSpace("auto-launch create " + account);
  let ps = await btask.pages();
  for (let i = ps.length - 1; i >= 1; i--) { try { await ps[i].close(); } catch (e) {} }
  const page = ps[0];

  const issues = [];
  let created = 0;
  const publishedList = [];

  for (const prod of selected.picked) {
    const pid = String(prod.product_id);
    const rate = prod.commission_rate;
    const roi = roiMap[rate];
    const earn = prod.per_order_commission;

    if (roi === undefined || earn === undefined) {
      issues.push({ node: "N3", product_id: pid, code: "MISSING_ROI_OR_EARN", detail: `佣金率 ${rate} / 每单佣金 ${earn}` });
      continue;
    }

    const resultFile = path.join(state.dir, "materials", pid + ".result.json");
    const mats = readJson(resultFile);
    if (!mats?.items?.length) {
      issues.push({ node: "N3", product_id: pid, code: "NO_MATERIALS", detail: "未下载到素材" });
      continue;
    }

    await page.goto("https://qianchuan.jinritemai.com/uni-creation/product?aavid=" + account);
    await page.waitForTimeout(8000);

    const clickExact = (txt, idx = -1) => page.evaluate((t, i) => {
      const els = [...document.querySelectorAll("button,div,span")].filter((e) => (e.innerText || "").trim() === t && e.getBoundingClientRect().width > 30);
      const e = els[i >= 0 ? i : els.length - 1];
      if (!e) return null;
      e.scrollIntoView({ block: "center" });
      const b = e.getBoundingClientRect();
      return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) };
    }, txt, idx);

    // 1) 添加商品
    let g = await clickExact("添加商品", 0);
    if (g) { await page.waitForTimeout(500); await page.mouse.click(g.x, g.y); await page.waitForTimeout(4000); }
    const row = await page.evaluate((id) => {
      const els = [...document.querySelectorAll("div,li,tr")].filter((e) => (e.innerText || "").includes("ID：" + id) && e.getBoundingClientRect().height > 40 && e.getBoundingClientRect().height < 180);
      const e = els[els.length - 1];
      if (!e) return null;
      e.scrollIntoView({ block: "center" });
      const b = e.getBoundingClientRect();
      return { x: Math.round(b.left + Math.min(200, b.width / 2)), y: Math.round(b.top + b.height / 2) };
    }, pid);
    if (row) { await page.waitForTimeout(400); await page.mouse.click(row.x, row.y); await page.waitForTimeout(1200); }
    g = await clickExact("确定");
    if (g) { await page.mouse.click(g.x, g.y); await page.waitForTimeout(4500); }

    // 2) 控成本
    g = await clickExact("控成本投放", 0);
    if (g) { await page.waitForTimeout(500); await page.mouse.click(g.x, g.y); await page.waitForTimeout(3500); }

    // 3) ROI：第一个可见「请输入」
    const roiG = await page.evaluate(() => {
      const el = [...document.querySelectorAll("input")].find((e) => (e.placeholder || "") === "请输入" && e.getBoundingClientRect().width > 0);
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) };
    });
    if (roiG) { await page.mouse.click(roiG.x, roiG.y); await page.keyboard.press("ControlOrMeta+A"); await page.keyboard.type(String(roi)); await page.waitForTimeout(1000); }

    // 4) 预算：滚动后找空「请输入」
    await page.evaluate(() => {
      const el = [...document.querySelectorAll("input")].find((e) => (e.placeholder || "") === "请输入" && e.value === "" && e.getBoundingClientRect().width > 0);
      if (el) el.scrollIntoView({ block: "center" });
    });
    await page.waitForTimeout(700);
    const budG = await page.evaluate(() => {
      const el = [...document.querySelectorAll("input")].find((e) => (e.placeholder || "") === "请输入" && e.value === "" && e.getBoundingClientRect().width > 0);
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) };
    });
    if (budG) { await page.mouse.click(budG.x, budG.y); await page.keyboard.type(String(budget)); await page.waitForTimeout(1000); }

    // 5) 自选素材展开 + 选素材商品
    await page.evaluate(() => {
      const els = [...document.querySelectorAll("div,span")].filter((e) => (e.innerText || "").trim() === "自选投放素材");
      const e = els[els.length - 1];
      if (e) { e.scrollIntoView({ block: "center" }); e.click(); }
    });
    await page.waitForTimeout(2000);
    const selG = await page.evaluate(() => {
      const el = [...document.querySelectorAll("input")].find((e) => (e.placeholder || "") === "请选择" && e.getBoundingClientRect().width > 0);
      if (!el) return null;
      el.scrollIntoView({ block: "center" });
      const b = el.getBoundingClientRect();
      return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) };
    });
    if (selG) {
      await page.waitForTimeout(600);
      await page.mouse.click(selG.x, selG.y);
      await page.waitForTimeout(1800);
      const opt = await page.evaluate((pname) => {
        const els = [...document.querySelectorAll("li,div,span")].filter((e) => (e.innerText || "").trim().includes(pname.slice(0, 12)) && e.getBoundingClientRect().width > 100 && e.getBoundingClientRect().height < 80);
        const e = els[els.length - 1];
        if (!e) return null;
        e.scrollIntoView({ block: "center" });
        return true;
      }, prod.product_name || "");
      if (opt) {
        await page.waitForTimeout(700);
        const optG = await page.evaluate((pname) => {
          const els = [...document.querySelectorAll("li,div,span")].filter((e) => (e.innerText || "").trim().includes(pname.slice(0, 12)) && e.getBoundingClientRect().width > 100 && e.getBoundingClientRect().height < 80);
          const e = els[els.length - 1];
          const b = e.getBoundingClientRect();
          return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) };
        }, prod.product_name || "");
        await page.mouse.click(optG.x, optG.y);
        await page.waitForTimeout(2000);
      }
    }

    // 6) 上传全部视频
    const paths = mats.items.map((x) => x.local_path).filter((p) => p && fs.existsSync(p));
    if (paths.length) {
      const chooserPromise = page.waitForFileChooser({ timeout: 20000 });
      let addG = await clickExact("添加视频");
      if (addG) { await page.waitForTimeout(500); await page.mouse.click(addG.x, addG.y); await page.waitForTimeout(2500); }
      // 切上传视频 tab
      await page.evaluate(() => {
        const els = [...document.querySelectorAll("div,span,li,button")].filter((e) => (e.innerText || "").trim() === "上传视频");
        const e = els[els.length - 1]; if (e) e.click();
      });
      await page.waitForTimeout(1800);
      const upG = await page.evaluate(() => {
        const els = [...document.querySelectorAll("span,div")].filter((e) => /点击上传/.test((e.innerText || "").trim()) && (e.innerText || "").trim().length < 30);
        const e = els[els.length - 1]; if (!e) return null;
        e.scrollIntoView({ block: "center" });
        const b = e.getBoundingClientRect();
        return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) };
      });
      if (upG) {
        await page.waitForTimeout(500);
        await page.mouse.click(upG.x, upG.y);
        try {
          const chooser = await chooserPromise;
          await chooser.setFiles(paths);
          for (let k = 0; k < 40; k++) {
            await page.waitForTimeout(5000);
            const busy = await page.evaluate(() => (document.body.innerText || "").match(/取消上传/g)?.length || 0);
            if (busy === 0) break;
          }
          const okG = await clickExact("确定");
          if (okG) { await page.mouse.click(okG.x, okG.y); await page.waitForTimeout(4000); }
        } catch (e) {
          issues.push({ node: "N3", product_id: pid, code: "UPLOAD_FAIL", detail: String(e.message || e).slice(0, 80) });
        }
      }
    }

    // 7) 标题：数量 = 视频数，简洁有区分度，≤55字
    const titles = mats.items.slice(0, paths.length || mats.items.length).map((x) => {
      const base = x.author ? `${x.author} ${x.sales_amount || ""} ${x.title || ""}` : (x.title || "五香烤花生带货短视频");
      return titleSafe(base, 55);
    });
    const uniqueTitles = [];
    const seen = new Set();
    for (const t of titles) {
      let candidate = t, n = 2;
      while (seen.has(candidate)) candidate = titleSafe(t.slice(0, 50) + "_" + n++, 55);
      seen.add(candidate); uniqueTitles.push(candidate);
    }
    for (let k = 0; k < uniqueTitles.length; k++) {
      g = await clickExact("添加标题");
      if (g) { await page.waitForTimeout(400); await page.mouse.click(g.x, g.y); await page.waitForTimeout(800); }
    }
    // 多轮补空
    for (let pass = 0; pass < 5; pass++) {
      const empties = await page.evaluate(() => [...document.querySelectorAll("input")].filter((e) => (e.placeholder || "").includes("请输入标题") && !e.value).length);
      if (!empties) break;
      const all = await page.evaluate(() => [...document.querySelectorAll("input")].filter((e) => (e.placeholder || "").includes("请输入标题")).map((e, i) => ({ i, v: e.value })));
      for (const it of all) {
        if (it.v) continue;
        const g2 = await page.evaluate((idx) => {
          const el = [...document.querySelectorAll("input")].filter((e) => (e.placeholder || "").includes("请输入标题"))[idx];
          if (!el) return null;
          el.scrollIntoView({ block: "center" });
          const b = el.getBoundingClientRect();
          return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) };
        }, it.i);
        if (!g2) continue;
        await page.waitForTimeout(600);
        await page.mouse.click(g2.x, g2.y);
        await page.keyboard.type(uniqueTitles[it.i] || "烤花生香酥可口解馋零食");
        await page.waitForTimeout(500);
      }
    }

    // 8) 计划名：保留系统时间戳，只替换中间字段
    const sysName = await page.evaluate(() => [...document.querySelectorAll("input")].find((e) => (e.placeholder || "").includes("请输入计划名称"))?.value || "");
    const timePart = (sysName.match(/_(\d{2}:\d{2}:\d{2})/) || [])[1] || new Date().toTimeString().slice(0, 8);
    const planName = `${date}_${rate}%-${roi}-${earn}_${timePart}`;
    const pg = await page.evaluate(() => {
      const el = [...document.querySelectorAll("input")].find((e) => (e.placeholder || "").includes("请输入计划名称"));
      if (!el) return null;
      el.scrollIntoView({ block: "center" });
      const b = el.getBoundingClientRect();
      return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) };
    });
    if (pg) {
      await page.waitForTimeout(600);
      await page.mouse.click(pg.x, pg.y);
      await page.keyboard.press("ControlOrMeta+A");
      await page.keyboard.type(planName);
      await page.waitForTimeout(1000);
    }

    writeJson(path.join(state.dir, "plans", pid + ".json"), {
      product_id: pid, product_name: prod.product_name,
      plan_name: planName, commission_rate: rate, roi_target: roi,
      budget, per_order_commission: earn, video_count: paths.length,
      titles: uniqueTitles.slice(0, paths.length), status: "draft",
      created_at: new Date().toISOString(),
    });
    created++;
    console.log("draft " + pid + " " + planName);

    // 发布：与草稿同一页面连续执行（step=create 时不发布）
    const launchedFile = path.join(skill_root, "state", "_launched_products.json");
    const already = new Set((readJson(launchedFile, []) || []).map((x) => String(x.product_id || x)));
    if (step === "all" && !already.has(pid)) {
      preReview(state, "N4", { product_id: pid });
      // 互斥确认可能直接弹，也可能点发布后才弹
      let pubG = await clickExact("发布计划");
      if (pubG) { await page.waitForTimeout(500); await page.mouse.click(pubG.x, pubG.y); await page.waitForTimeout(6000); }
      const hasConfirm = await page.evaluate(() => /确认发布/.test(document.body.innerText || ""));
      if (hasConfirm) {
        const cf = await clickExact("确认发布");
        if (cf) { await page.mouse.click(cf.x, cf.y); await page.waitForTimeout(9000); }
      }
      // 校验发布结果：回到投放管理页找计划名
      const ok = await page.evaluate((pname) => (document.body.innerText || "").replace(/\s+/g, " ").includes(pname), planName);
      const planJson = readJson(path.join(state.dir, "plans", pid + ".json")) || {};
      planJson.status = ok ? "published" : "publish_failed";
      planJson.published_at = ok ? new Date().toISOString() : null;
      writeJson(path.join(state.dir, "plans", pid + ".json"), planJson);
      publishedList.push({ product_id: pid, plan_name: planName, ok });
      if (ok) {
        const all = readJson(launchedFile, []) || [];
        if (!all.some((x) => String(x.product_id || x) === pid)) all.push({ product_id: pid, date });
        writeJson(launchedFile, all);
      } else {
        issues.push({ node: "N4", product_id: pid, code: "PUBLISH_FAILED", detail: "发布后未在列表找到计划名" });
      }
      postReview(state, "N4", { count: ok ? 1 : 0, product_id: pid }, 1, ok ? [] : [{ node: "N4", product_id: pid, code: "PUBLISH_FAILED" }]);
    } else if (already.has(pid)) {
      issues.push({ node: "N4", product_id: pid, code: "ALREADY_LAUNCHED", detail: "已发布，跳过" });
    }
  }

  markNode(state, "N3", "done", { created });
  postReview(state, "N3", { count: created }, selected.picked.length, issues);
  if (step === "create") { console.log(JSON.stringify(finalDigest(state, "N3"))); process.exit(0); }
}

// ---------- N4 状态汇总（发布已在 N3 循环内同页完成）----------
if (step === "all" || step === "publish") {
  if (shouldSkip(state, "N4", skipList)) {
    skipNode(state, "N4", "skip_nodes 或已完成");
  } else if (step === "publish") {
    // 单独跑 publish 时，没有同页上下文，记录提示并跳过
    const issue = { node: "N4", code: "NO_CONTEXT", detail: "发布须与 N3 同页执行，请使用 step=all" };
    markNode(state, "N4", "skipped", { reason: issue.detail });
    postReview(state, "N4", { count: 0 }, selected.picked.length, [issue]);
  } else {
    const publishedCount = publishedList.filter((x) => x.ok).length;
    writeJson(path.join(state.dir, "published.json"), { run_id: state.run.run_id, items: publishedList });
    markNode(state, "N4", publishedCount ? "done" : "partial", { published: publishedCount });
  }
}

// ---------- N5 异常通知（不阻塞）----------
if (step === "all") {
  if (!shouldSkip(state, "N5", skipList)) {
    const issues = state.reviews.filter((r) => r.phase === "post" && r.issues?.length).flatMap((r) => r.issues);
    const notify = issues.length > 0;
    writeJson(path.join(state.dir, "review_final.json"), {
      run_id: state.run.run_id, at: new Date().toISOString(),
      notify, blocking: false, issue_count: issues.length, issues,
    });
    markNode(state, "N5", notify ? "notified" : "clean", { notify });
    console.log(JSON.stringify({ run_id: state.run.run_id, notify, issue_count: issues.length, issues: issues.slice(0, 20) }));
  }
}
