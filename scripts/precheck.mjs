// 环境自检：30 秒内判断 ego 浏览器现在能不能真干活，避免把时间耗在"试了 8 个脚本才发现是进程挂了"。
//
// 用法：
//   ego-browser nodejs -e "await import('file:///C:/Users/kevin/.workbuddy/skills/douyin-auto-launch/scripts/precheck.mjs')"
//   指定账号 profile：
//   ego-browser nodejs -e "globalThis.__PRECHECK_PROFILE='Default'; await import('file:///.../precheck.mjs')"
//
// 输出 ok=true 才可以开跑；ok=false 时 hint 会说明该做什么。

const t0 = Date.now();
const out = { ego: false, renderer: false, buyin: false, login: false };
let space = null;

const profile = globalThis.__PRECHECK_PROFILE;
try {
  space = profile ? await taskSpace("precheck " + Date.now(), { profileId: profile }) : await taskSpace("precheck " + Date.now());
  out.ego = true;
} catch (e) {
  out.error = "建不出任务空间: " + String(e.message || e).slice(0, 120);
}

if (space) {
  try {
    const page = (await space.pages())[0];

    // 1) 渲染进程是否活着：本地 data: 页，完全不需要网络。
    //    这一步超时 = 渲染层挂了，重启 ego lite 才能恢复，后面的网络测试没必要做。
    try {
      await page.goto("data:text/html,<h1>ok</h1>", { timeout: 10000, waitUntil: "domcontentloaded" });
      out.renderer = (await page.evaluate(() => document.body.innerText)) === "ok";
    } catch (e) {
      out.rendererError = String(e.message || e).slice(0, 100);
    }

    // 2) 百应能否打开、登录态是否还在
    if (out.renderer) {
      try {
        await page.goto("https://buyin.jinritemai.com/dashboard/merch-picking-library", {
          timeout: 25000,
          waitUntil: "domcontentloaded",
        });
        // 商品列表是异步渲染的（实测要 12-14 秒），轮询到出现「加选品车」才算真的能用。
        // 「选品广场」只是页面框架，出现它只说明页面打开了，不代表登录态和列表可用。
        const deadline = Date.now() + 20000;
        while (Date.now() < deadline) {
          const info = await page.evaluate(() => {
            const t = document.body.innerText || "";
            return {
              hasSquare: /选品广场/.test(t),
              hasCart: /加选品车/.test(t),
              needLogin: /扫码登录|登录后查看|请先登录/.test(t.slice(0, 400)),
            };
          });
          if (info.hasCart) { out.buyin = true; out.login = true; break; }
          if (info.hasSquare) out.buyin = true; // 框架已出，继续等商品列表
          if (info.needLogin) { out.hint = "登录态失效，需要手动扫码登录"; break; }
          await page.waitForTimeout(500);
        }
        if (!out.login && !out.hint) {
          out.hint = out.buyin ? "页面打开了但商品列表没出，可能加载慢或需手动登录" : "百应打开超时或页面空白，检查网络/代理";
        }
      } catch (e) {
        out.buyinError = String(e.message || e).slice(0, 100);
        out.hint = "百应打不开，检查网络/代理";
      }
    } else {
      out.hint = "ego 渲染进程没有响应：彻底退出 ego lite 再重新打开（命令行重启无效）";
    }
  } finally {
    try { await space.finish({ keep: [] }); } catch (e) {}
  }
}

out.ms = Date.now() - t0;
out.ok = out.ego && out.renderer && out.login;
console.log(JSON.stringify(out, null, 1));
if (!out.ok) process.exitCode = 1;
