---
name: guche-video
description: 电商_短视频带货项目的「挂车视频」出片技能。当用户说「挂车视频」或给出产品名+产品链接+参考视频并要求出片时，应使用本技能：从百应商品页取主图，套固定模板生成 5-8 秒竖版商品展示 MP4（三背景+整帧平滑平移+品名字幕+配乐+AI标识）。仅在本项目内生效。
agent_created: true
---

# 挂车视频出片

## 用途

把「一条指令 → 一个可直接使用的 MP4」固化为默认流程。老板在本项目内说「挂车视频」并给出产品链接时，直接执行，不再输出工具清单、方案对比或长文档。

## 触发条件

- 用户说「挂车视频」；或
- 用户给出产品名 + 产品链接 + 参考视频，要求制作商品展示视频。

若参考视频未提供，默认沿用两条微信样片风格：5–8 秒、720×1280、同款商品 2–3 场景、缓慢推拉 + 切场 + 模糊底 + 底部品名条。

## 硬前提

1. 全自动：从取图到出片全程不需要老板经手。需要扫码/登录/验证码时，停下明确报阻塞，不猜不绕。
2. 只交 1 个成品 MP4；不输出方案文档，不反复追问。
3. 速度：单条尽量控制在 30 秒内（不含首次登录）。合成环节实测约 3 秒。

## 工作流

### 第 1 步：读环境（新对话开场必做）

- 读 `E:\ecom_project\00-项目总控\账号与环境_README_v1.md`
- 读 `D:\DSH-无限制\测试项目\work\ego账号隔离配置清单.json`
- 目的：确认账号↔profile、登录态、已完成事项，不重复劳动、不搞混账号。

### 第 2 步：取主图（关键，别再踩坑）

**取图硬规则：只用主图 = 商品页缩略图列表第一张**（DOM 中 box y 最小的那张 `ecom-shop-material` 图）。不要自己挑别的图，不要按 naturalWidth≥800 过滤——2026-12-14 曾因尺寸过滤漏掉真正的 760×760 主图，被纠正三次。

用 ego-browser，**只 goto + evaluate 取图片 URL，不截图、不 snapshot**：

```js
const task = await taskSpace("<唯一空间名>");
const page = task.page("p1");
await page.goto("<产品链接>", { timeout: 60000 });
await page.waitForTimeout(3000);
const imgs = await page.evaluate(() =>
  [...document.images]
    .filter((im) => (im.src || "").includes("ecom-shop-material"))
    .map((im) => ({ src: im.currentSrc || im.src, w: im.naturalWidth, h: im.naturalHeight,
                    y: Math.round(im.getBoundingClientRect().y) }))
    .sort((a, b) => a.y - b.y)
);
console.log(JSON.stringify(imgs, null, 2));
```

取 `y` 最小的那张（通常是 760×760），并行 `curl` 下载。用完 `task.finish({ keep: [] })` 关闭空间。

百应需登录；未登录则报阻塞，请老板本人扫码。

### 第 3 步：套模板出片

主图常自带营销大字/加号/特写，抠图去不干净、裁切会切掉商品。**默认做法：整张主图等比缩放作贴图**，保留原图完整，不抠图、不裁切。

调用 `scripts/build_video.sh`，参数是「主图路径、品名、输出目录」：

```bash
bash <skill目录>/scripts/build_video.sh "<主图路径>" "<品名>" "<输出目录>"
```

脚本做：三套纯色背景（浅灰/粉/米）→ 整帧合成 → 余弦缓入缓出的同步平移（镜头2反向、镜头3纵向）→ 0.5秒切场 → 全宽柔和深色字幕条 + 粗体白字 → 左下角「AI生成」标识 → 本地 BGM（loudnorm -14 LUFS）→ H.264 720×1280/30fps 成品。

依赖：FFmpeg 在 `E:/ecom_tools/bin/ffmpeg.exe`；字体 `C:/Windows/Fonts/msyhbd.ttc`；BGM 在 `E:/ecom_tools/mpt/.venv/Lib/site-packages/app/_assets/resource/songs/`。这些路径已在本机验证。

### 第 4 步：质检

脚本内置 `blackdetect` + `freezedetect`。另抽 1s / 3.5s / 6s 三帧拼图核对：商品完整、字幕正确、三背景不同、无黑帧。

### 第 5 步：交付与记录

用 `present_files` 打开成品 MP4；简报：用时、规格、是否阻塞。把本次执行追加到 `.workbuddy/memory/YYYY-MM-DD.md`。

## 边界

- 不用 designkit-skills 等需要老板自己申请 API Key 的方案（违反全自动）。
- rembg 本地安装已证伪（清华源无包、官方源超时），不要再装。抠图仅在老板明确要「干净单品版」时才做，走云端 matting。
- 配乐商用授权发布前需确认；本机曲库仅用于出片。
- 参考样片自身「保温杯前后不同款」是缺陷，不照抄；必须锁同一商品。

## 详细背景

历史试错与版本对比见 `references/history.md`。
